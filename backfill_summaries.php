<?php
// backfill_summaries.php — 既存の文字起こし(whisper.json)で、まとめ(summary.json)が無いものを一括生成。
// CLI 専用（Web からは実行させない）。使い終わったら削除する。
if (php_sapi_name() !== 'cli') { http_response_code(403); echo "cli only\n"; exit; }
require_once __DIR__ . '/summary_util.php';

$meta = __DIR__ . '/meta/';
$targets = [];
foreach (scandir($meta) as $f) {
    if (preg_match('/^([0-9a-f-]{36})\.whisper\.json$/', $f, $m)) {
        $u = $m[1];
        if (!is_file($meta . $u . '.summary.json')) $targets[] = $u;
    }
}
$total = count($targets);
echo "need summary: $total\n";
$ok = 0; $ng = 0; $i = 0;
foreach ($targets as $u) {
    $i++;
    $r = pr_autocache_summary($u, false, 'auto(backfill)');
    if ($r) { $ok++; echo "[$i/$total] OK  $u\n"; }
    else    { $ng++; echo "[$i/$total] --  $u (まとめ材料なし/生成失敗)\n"; }
    usleep(200000);   // 軽くディレイ（API への配慮）
}
echo "done: ok=$ok ng=$ng\n";
