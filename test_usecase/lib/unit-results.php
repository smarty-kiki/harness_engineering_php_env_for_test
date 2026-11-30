<?php

// 把 PHPUnit 的 JUnit XML 转成轮次用例结果格式（layer=unit），供轮次报告与 8080 展示。
// 单测计数单独展示，不进入黑盒（前端 / 接口 / CLI）的全量通过率。
//
// 用法：php unit-results.php <junit.xml> <unit-results.json>

$xml_file = $argv[1] ?? '';
$out_file = $argv[2] ?? '';

if ($xml_file === '' || ! is_file($xml_file)) {
    fwrite(STDERR, "JUnit XML 不存在：{$xml_file}\n");
    exit(1);
}

if ($out_file === '') {
    fwrite(STDERR, "缺少输出文件路径\n");
    exit(2);
}

libxml_use_internal_errors(true);

$xml = simplexml_load_file($xml_file);

if ($xml === false) {
    fwrite(STDERR, "解析 JUnit XML 失败：{$xml_file}\n");
    exit(1);
}

$cases = [];
$seen = [];

// testsuite 可能按类嵌套，递归收集 testcase；同名用例只记一次
$walk = function ($node) use (&$walk, &$cases, &$seen) {

    foreach ($node->children() as $child) {

        $tag = $child->getName();

        if ($tag === 'testsuite') {
            $walk($child);
            continue;
        }

        if ($tag !== 'testcase') {
            continue;
        }

        $class = trim((string) ($child['class'] ?? $child['classname'] ?? ''));
        $name = trim((string) ($child['name'] ?? ''));
        $key = $class.'::'.$name;

        if (isset($seen[$key])) {
            continue;
        }

        $seen[$key] = true;

        $status = 'passed';
        $expected = '';
        $actual = '';

        foreach ($child->children() as $result) {

            $result_tag = $result->getName();

            if ($result_tag === 'failure' || $result_tag === 'error') {
                $status = 'failed';
                $actual = trim((string) $result);
                break;
            }

            if ($result_tag === 'skipped') {
                $status = 'not_run';
                $actual = trim((string) $result) ?: 'PHPUnit 标记为跳过';
            }
        }

        if ($status === 'failed') {
            $expected = 'PHPUnit 用例通过';
        } elseif ($status === 'not_run') {
            $expected = 'PHPUnit 用例执行';
        }

        $case = [
            'layer' => 'unit',
            'name' => ($class !== '' ? $class.'::' : '').$name,
            'status' => $status,
            'duration_ms' => (int) round(((float) ($child['time'] ?? 0)) * 1000),
        ];

        if ($expected !== '') {
            $case['expected'] = $expected;
        }

        if ($actual !== '') {
            $case['actual'] = mb_substr($actual, 0, 500);
        }

        $cases[] = $case;
    }
};

$walk($xml);

$total = count($cases);
$passed = count(array_filter($cases, function ($case) {
    return $case['status'] === 'passed';
}));
$failed = count(array_filter($cases, function ($case) {
    return $case['status'] === 'failed';
}));
$not_run = $total - $passed - $failed;

$result = [
    'layer' => 'unit',
    'total' => $total,
    'passed' => $passed,
    'failed' => $failed,
    'not_run' => $not_run,
    'cases' => $cases,
];

$json = json_encode($result, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);

if ($json === false || file_put_contents($out_file, $json."\n") === false) {
    fwrite(STDERR, "写入 {$out_file} 失败\n");
    exit(1);
}

echo "单元测试：{$passed}/{$total} 通过".($failed ? "，失败 {$failed}" : '').($not_run ? "，跳过 {$not_run}" : '')."\n";

exit(0);
