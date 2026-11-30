<?php
/**
 * 通用数据库查询工具：执行一条只读查询，并按期望行数 / 首行字段值核对结果。
 *
 * 运行（调用方一般设置 HARNESS_COVERAGE=0，避免工具自身进入黑盒覆盖率）：
 *   HARNESS_COVERAGE=0 php fixtures/db_check.php \
 *     --sql="select name,note from demo where id = 1" \
 *     --expect-rows=1 \
 *     --expect-json='{"name":"示例","note":"n"}'
 *
 * 参数：
 *   --sql=...             必填，单条 select / with 查询
 *   --expect-rows=N       期望返回行数（可选）
 *   --expect-json={...}   期望首行的字段值（可选，按字符串比较，缺列视为不符）
 *   --middleware=entity   数据库连接配置键，默认 entity（与 ORM 同一份库）
 *
 * 输出：JSON { passed, sql, rows, checks }
 * 退出码：0 通过；1 不符或查询失败；2 用法错误。
 *
 * 本工具是测试辅助，不属于业务代码；业务代码写库必须经 entity + unit_of_work。
 */

chdir(getenv('PRJ_HOME') ?: getcwd());

include 'bootstrap.php';

$options = [];

foreach (array_slice($argv, 1) as $arg) {
    if (preg_match('/^--([^=]+)=(.*)$/s', $arg, $match)) {
        $options[$match[1]] = $match[2];
    }
}

$sql = trim($options['sql'] ?? '');

if ($sql === '') {
    fwrite(STDERR, "usage: db_check.php --sql='select ...' [--expect-rows=N] [--expect-json='{...}'] [--middleware=entity]\n");
    exit(2);
}

// 只允许单条 select / with：去掉整行注释后校验前缀，并禁止分号串联多条语句
$without_comments = preg_replace('/^\s*(--[^\n]*|#[^\n]*)$/m', '', $sql);
$normalized = trim($without_comments);

if (! preg_match('/^(select|with)\b/i', $normalized)) {
    fwrite(STDERR, "db_check 只允许单条 select / with 查询\n");
    exit(2);
}

if (str_contains(rtrim($normalized, "; \t\n\r"), ';')) {
    fwrite(STDERR, "db_check 只允许单条查询，不要用分号串联多条语句\n");
    exit(2);
}

$middleware = $options['middleware'] ?? 'entity';

try {
    $rows = db_query($sql, [], $middleware);
} catch (throwable $ex) {
    echo json_encode([
        'passed' => false,
        'sql' => $sql,
        'error' => $ex->getMessage(),
        'rows' => [],
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)."\n";

    exit(1);
}

$checks = [];
$passed = true;

if (isset($options['expect-rows'])) {
    $expect_rows = (int) $options['expect-rows'];
    $actual_rows = count($rows);
    $check = [
        'name' => '返回行数',
        'expected' => $expect_rows,
        'actual' => $actual_rows,
        'passed' => $expect_rows === $actual_rows,
    ];
    $checks[] = $check;
    $passed = $passed && $check['passed'];
}

if (isset($options['expect-json'])) {
    $expect = json_decode($options['expect-json'], true);

    if (! is_array($expect)) {
        fwrite(STDERR, "expect-json 不是合法 JSON 对象\n");
        exit(2);
    }

    $first = $rows[0] ?? [];

    foreach ($expect as $column => $expected_value) {
        $actual_value = array_key_exists($column, $first) ? $first[$column] : '<missing>';
        $check = [
            'name' => '首行字段 '.$column,
            'expected' => (string) $expected_value,
            'actual' => (string) $actual_value,
            'passed' => (string) $actual_value === (string) $expected_value,
        ];
        $checks[] = $check;
        $passed = $passed && $check['passed'];
    }
}

if (! $checks) {
    $checks[] = [
        'name' => '查询可执行',
        'expected' => '查询成功',
        'actual' => '查询成功，返回 '.count($rows).' 行',
        'passed' => true,
    ];
}

echo json_encode([
    'passed' => $passed,
    'sql' => $sql,
    'rows' => $rows,
    'checks' => $checks,
], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)."\n";

exit($passed ? 0 : 1);
