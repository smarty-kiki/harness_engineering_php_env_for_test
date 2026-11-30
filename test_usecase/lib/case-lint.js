/**
 * 用例审计预检：读取轮次目录下的三层结果，在生成覆盖率与报告之前提前执行验收审计。
 *
 * run-all.sh 在接口 / CLI 阶段结束后自动调用（存在本文件时），这样「漏写 via_page /
 * unreachable_reason」「写数据没查库」「设计元数据缺字段」「通过用例没有检查点」能在
 * 阶段结束立即暴露，不用等到最后 round-report 才判负。
 *
 * 用法：
 *   node lib/case-lint.js <round_dir> [--strict]
 *
 * 退出码：0 通过或非严格模式；1 有违规且 --strict；2 用法错误。
 * 缺失的层结果文件按空层处理（例如接口阶段刚结束时 CLI 还没跑）。
 */

const fs = require('fs');
const path = require('path');

const roundDir = process.argv[2] || '';
const strict = process.argv.includes('--strict');

if (!roundDir) {
    console.error('usage: node lib/case-lint.js <round_dir> [--strict]');
    process.exit(2);
}

function loadHarnessModule(name) {
    const candidates = [
        path.join('/usr/local/share/harness/coverage', name),
        path.join(__dirname, '..', '..', name),
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            try {
                return require(candidate);
            } catch {
                return null;
            }
        }
    }

    return null;
}

const caseDesign = loadHarnessModule('case-design.js');
const checkpoints = loadHarnessModule('checkpoints.js');

function readLayer(name) {
    try {
        const data = JSON.parse(fs.readFileSync(path.join(roundDir, name), 'utf8'));

        return { cases: Array.isArray(data.cases) ? data.cases : [] };
    } catch {
        return { cases: [] };
    }
}

const layers = {
    frontend: readLayer('frontend-cases.json'),
    api: readLayer('api-results.json'),
    cli: readLayer('cli-results.json'),
};

// 与 round-report 的页面穿透审计保持一致：via_page 必须能在本轮页面用例中找到。
// 预检只跑接口 / CLI 层时前端结果为空，此时退化为「必须填写 via_page 或 unreachable_reason」，
// 不校验 via_page 能否命中（等前端层一起跑完的整轮再由报告做严格校验）。
function pageFirstAudit() {
    const frontendCases = layers.frontend.cases.filter((item) => !item.synthetic);
    const frontendNames = new Set(frontendCases.map((item) => item.name));
    const frontendAvailable = frontendCases.length > 0;
    const apiCliCases = [...layers.api.cases, ...layers.cli.cases].filter((item) => !item.synthetic);
    const violations = [];

    for (const item of apiCliCases) {
        const via = String(item.via_page || '').trim();
        const reason = String(item.unreachable_reason || '').trim();

        if (via !== '') {
            if (frontendAvailable && !frontendNames.has(via)) {
                violations.push({ layer: item.layer, name: item.name, reason: `via_page 指向不存在的前端用例：${via}` });
            }

            continue;
        }

        if (reason === '') {
            violations.push({ layer: item.layer, name: item.name, reason: '缺少 via_page 或 unreachable_reason' });
        }
    }

    return { total: apiCliCases.length, violations, frontend_available: frontendAvailable };
}

// 与 round-report 的落库校验保持一致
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

function dataCheckAudit() {
    const cases = Object.values(layers).flatMap((layer) => layer.cases).filter((item) => !item.synthetic);
    const mutating = cases.filter((item) => item.mutates_data === true || item.mutates_data === 'true');
    const violations = [];

    for (const item of mutating) {
        if (!hasDbVerification(item)) {
            violations.push({ layer: item.layer, name: item.name, reason: '写数据用例缺少 db_verification' });
        }
    }

    return { mutating: mutating.length, verified: mutating.length - violations.length, violations };
}

const pageFirst = pageFirstAudit();
const dataCheck = dataCheckAudit();
const designCheck = caseDesign ? caseDesign.designAudit(layers) : null;
const checkpointAudit = checkpoints ? checkpoints.checkpointAudit(layers) : null;
const checkpointCoverage = checkpoints ? checkpoints.checkpointCoverageAudit(layers) : null;

console.log(`用例预检：前端 ${layers.frontend.cases.length} · 接口 ${layers.api.cases.length} · CLI ${layers.cli.cases.length}`);
console.log(`页面穿透：接口 / CLI 用例 ${pageFirst.total}，未分类 ${pageFirst.violations.length}${pageFirst.frontend_available ? '' : '（前端层无结果，via_page 仅校验是否填写）'}`);
console.log(`落库校验：写数据 ${dataCheck.mutating}，已校验 ${dataCheck.verified}，未校验 ${dataCheck.violations.length}`);

if (designCheck) {
    console.log(`设计元数据：带元数据 ${designCheck.metadata_cases}/${designCheck.total_cases}，元数据错误 ${designCheck.violations.length}`);
}

if (checkpointAudit) {
    console.log(`检查点：总 ${checkpointAudit.total} · 已测试 ${checkpointAudit.tested} · 未通过 ${checkpointAudit.failed} · 未测试 ${checkpointAudit.not_tested}`);
}

if (checkpointCoverage) {
    console.log(`检查点覆盖：通过用例 ${checkpointCoverage.with_checkpoints}/${checkpointCoverage.passed_cases}，缺少 ${checkpointCoverage.missing}`);
}

const violations = [
    ...pageFirst.violations.map((item) => ({ ...item, kind: '页面穿透' })),
    ...dataCheck.violations.map((item) => ({ ...item, kind: '落库校验' })),
    ...(designCheck ? designCheck.violations.map((item) => ({ ...item, kind: '设计元数据' })) : []),
    ...(checkpointCoverage ? checkpointCoverage.violations.map((item) => ({ ...item, kind: '检查点覆盖' })) : []),
    ...(checkpointAudit ? checkpointAudit.violations.map((item) => ({ ...item, kind: '检查点' })) : []),
];

if (violations.length) {
    console.error(`\n发现 ${violations.length} 条用例审计问题：`);

    for (const item of violations.slice(0, 50)) {
        console.error(`  [${item.kind}] [${item.layer || '-'}] ${item.name}：${item.reason || ''}`);
    }

    if (violations.length > 50) {
        console.error(`  另有 ${violations.length - 50} 条未展示`);
    }

    if (strict) {
        process.exit(1);
    }
}

process.exit(0);
