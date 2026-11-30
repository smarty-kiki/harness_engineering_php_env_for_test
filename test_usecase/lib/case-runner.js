/**
 * 通用用例运行器（Node，零依赖）：三层用例共用同一套 runCase / checkpoint / 落库回填 / 结果写出。
 *
 * 目标是把「用例结果 JSON 的字段契约」收在一处，避免各项目手写时漏字段：
 *   - 接口 / CLI 用例缺 via_page 与 unreachable_reason 时立即报错；
 *   - 写数据用例没有 db_verification 时立即报错；
 *   - 通过用例没有检查点时立即报错；
 *   - 失败用例缺 expected / actual 时立即报错。
 *
 * 用法（放在项目 tests/api/run.js 或 tests/cli/run.js）：
 *
 *   const { createRunner } = require('../../lib/case-runner');
 *
 *   const runner = createRunner({ layer: 'api', system: '业务系统' });
 *
 *   await runner.runCase({
 *       name: '接口：创建记录后落库',
 *       case_id: 'SYS-MOD-001',
 *       design_method: '场景检查',
 *       test_unit: '创建按钮',
 *       test_point: '场景检查-合法参数创建记录并落库',
 *       case_kind: 'positive',
 *       operation_steps: '1、提交创建请求；2、查询业务表',
 *       expected: '记录创建成功且数据库存在记录',
 *       actual_ok: '接口返回成功，数据库记录字段正确',
 *       mutates_data: true,
 *       db_checks: [{ table: 'demo', expect: '创建后 1 行且字段正确' }],
 *   }, async ({ check, db }) => {
 *       // check(name, expected, actual)：不相等抛错并中断当前用例，自动记一个检查点
 *       check('接口 code', 0, response.code);
 *
 *       // db(index, actual)：按 db_checks 的下标回填数据库实际结果
 *       db(0, 'id=900001，name=示例');
 *   });
 *
 *   const result = runner.finish(process.env.ROUND_DIR, 'api-results.json');
 *   process.exitCode = result.failed > 0 ? 1 : 0;
 *
 * 需要记录「计划了但未执行」的检查点时用 checkpoint(name, 'not_run', expected, actual)。
 * 字段校验失败会以异常抛出（strict 默认开启），调用方不做 catch 时会立即终止该层执行。
 */

const fs = require('fs');
const path = require('path');

const LAYERS = ['frontend', 'api', 'cli'];

function hasDbVerification(item) {
    const value = item.db_verification;

    if (typeof value === 'string') {
        return value.trim() !== '';
    }

    if (Array.isArray(value)) {
        return value.filter(Boolean).length > 0;
    }

    if (!value || typeof value !== 'object' || value.checked === false) {
        return false;
    }

    if (Array.isArray(value.checks) && value.checks.filter(Boolean).length > 0) {
        return true;
    }

    return value.passed === true || String(value.actual || value.detail || value.expect || '').trim() !== '';
}

function createRunner(options = {}) {
    const layer = options.layer;

    if (!LAYERS.includes(layer)) {
        throw new Error(`createRunner 的 layer 必须是 ${LAYERS.join(' / ')}`);
    }

    const system = options.system || '';
    const strict = options.strict !== false;
    const cases = [];
    const startedAt = Date.now();

    function validate(item) {
        const problems = [];

        if (!item.name) {
            problems.push('缺少 name');
        }

        if (layer !== 'frontend' && !item.via_page && !item.unreachable_reason) {
            problems.push('接口 / CLI 用例缺少 via_page 或 unreachable_reason');
        }

        if (item.mutates_data && !hasDbVerification(item)) {
            problems.push('写数据用例缺少 db_verification（用 db_checks + ctx.db() 回填）');
        }

        if (item.status === 'failed' && (!item.expected || !item.actual)) {
            problems.push('失败用例缺少 expected / actual');
        }

        if (item.status === 'passed' && item.checkpoints.length === 0) {
            problems.push('通过用例没有检查点');
        }

        return problems;
    }

    async function runCase(meta, fn) {
        const caseStarted = Date.now();
        const checkpoints = [];
        const dbChecks = (meta.db_checks || []).map((item) => ({
            table: item.table || '',
            id: item.id || '-',
            expect: item.expect || '',
            actual: '',
        }));

        let error = null;

        const check = (name, expected, actual) => {
            const expectedText = String(expected);
            const actualText = String(actual);
            const passed = expectedText === actualText;

            checkpoints.push({
                name,
                status: passed ? 'passed' : 'failed',
                expected: expectedText,
                actual: actualText,
            });

            if (!passed) {
                throw new Error(`${name}：期望 ${expectedText}，实际 ${actualText}`);
            }
        };

        const checkpoint = (name, status = 'passed', expected = '', actual = '') => {
            if (!['passed', 'failed', 'not_run'].includes(status)) {
                throw new Error(`检查点状态必须是 passed / failed / not_run，实际：${status}`);
            }

            checkpoints.push({
                name,
                status,
                expected: String(expected),
                actual: String(actual),
            });
        };

        const ctx = {
            check,
            checkpoint,
            db(index, actual) {
                if (dbChecks[index]) {
                    dbChecks[index].actual = String(actual);
                }
            },
        };

        try {
            await fn(ctx);
        } catch (ex) {
            error = ex;
        }

        const dbVerification = meta.db_verification !== undefined
            ? meta.db_verification
            : (meta.mutates_data === true
                ? {
                    passed: !error && dbChecks.length > 0 && dbChecks.every((item) => item.actual !== ''),
                    checks: dbChecks,
                }
                : undefined);

        const item = {
            layer,
            name: meta.name || '',
            status: error ? 'failed' : 'passed',
            duration_ms: Date.now() - caseStarted,
            expected: meta.expected || '',
            actual: error ? error.message : (meta.actual_ok || meta.actual || ''),
            case_id: meta.case_id || '',
            system: meta.system || system,
            module: meta.module || '',
            design_method: meta.design_method || '',
            test_unit: meta.test_unit || '',
            test_point: meta.test_point || '',
            case_kind: meta.case_kind || '',
            operation_steps: meta.operation_steps || '',
            via_page: meta.via_page || '',
            unreachable_reason: meta.unreachable_reason || '',
            mutates_data: meta.mutates_data === true,
            db_verification: dbVerification,
            checkpoints,
        };

        const problems = validate(item);

        if (problems.length && strict) {
            throw new Error(`用例字段校验失败（${item.name || '未命名用例'}）：${problems.join('；')}`);
        }

        if (problems.length) {
            item.actual = `${item.actual}（字段问题：${problems.join('；')}）`.trim();
        }

        cases.push(item);

        return item;
    }

    function finish(roundDir, fileName) {
        const result = {
            cases,
            total: cases.length,
            passed: cases.filter((item) => item.status === 'passed').length,
            failed: cases.filter((item) => item.status === 'failed').length,
            not_run: 0,
            duration_ms: Date.now() - startedAt,
        };

        if (roundDir && fileName) {
            fs.mkdirSync(roundDir, { recursive: true });
            fs.writeFileSync(path.join(roundDir, fileName), JSON.stringify(result, null, 2));
        }

        return result;
    }

    return { runCase, finish, cases };
}

module.exports = { createRunner, hasDbVerification, LAYERS };
