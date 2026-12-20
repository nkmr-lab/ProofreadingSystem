<?php
// summary_util.php — チェック音声の文字起こしから「まとめ」を生成・キャッシュ。
// api.php（オンデマンド生成）・transcribe.php（文字起こし完了時の自動生成）・backfill(CLI) で共用＝1ソース。
require_once __DIR__ . '/config_util.php';   // local_config()
require_once __DIR__ . '/transcribe_lib.php'; // clean_transcript_text()（幻聴を除いたまとめ材料）

function pr_su_meta_dir() {
    $d = __DIR__ . '/meta/';
    if (!is_dir($d)) { @mkdir($d, 0755, true); @file_put_contents($d . '.htaccess', "Require all denied\n"); }
    return $d;
}

// 文字起こし(whisper.json)から {points, overall} を生成。材料が無い/失敗なら null。
function pr_build_summary($uuid) {
    $raw = pr_su_meta_dir() . $uuid . '.whisper.json';
    if (!is_file($raw)) return null;
    $j = json_decode(@file_get_contents($raw), true);
    if (!is_array($j)) return null;
    // 材料は「幻聴を除いたきれいな本文」：gpt-4o-transcribe 本文があれば優先、無ければ実発話whisper。
    $gptFile = pr_su_meta_dir() . $uuid . '.gpt.json';
    $gptText = '';
    if (is_file($gptFile)) { $g = json_decode(@file_get_contents($gptFile), true); if (is_array($g)) $gptText = (string)($g['text'] ?? ''); }
    $text = clean_transcript_text($j, $gptText);
    if ($text === '') return null;

    $key = (string)(local_config()['openai_key'] ?? '');
    if ($key === '') return null;

    $payload = [
        'model'           => 'gpt-4o-mini',
        'temperature'     => 0.2,
        'response_format' => ['type' => 'json_object'],
        'messages'        => [
            ['role' => 'system', 'content' => 'これは論文の校正（添削）を口頭で述べた録音の文字起こしです。チェック者がどんな指摘・助言をしたかを、依頼者が後で見返せるように日本語でまとめてください。返答は valid JSON のみ（コードフェンス・markdown禁止）。キー:'
                . ' "points"=指摘・助言の要点の配列（各要素は簡潔な1文。重要なものから最大8件程度。無ければ空配列）、'
                . ' "overall"=全体のひとこと所感（2〜3文）。'
                . ' 文字起こしに書かれていないことは足さないこと。相づち・雑談は省くこと。'],
            ['role' => 'user',   'content' => mb_substr($text, 0, 24000)],
        ],
    ];
    $ch = curl_init('https://api.openai.com/v1/chat/completions');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $key, 'Content-Type: application/json'],
        CURLOPT_POSTFIELDS => json_encode($payload, JSON_UNESCAPED_UNICODE),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 60,
    ]);
    $resp = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if ($code < 200 || $code >= 300) return null;

    $d = json_decode($resp, true);
    $content = $d['choices'][0]['message']['content'] ?? '';
    $parsed = json_decode($content, true);
    if (!is_array($parsed)) return null;

    $points = [];
    foreach ((array)($parsed['points'] ?? []) as $p) {
        $p = trim(preg_replace('/\s+/u', ' ', (string)$p));
        if ($p !== '') $points[] = mb_substr($p, 0, 300);
    }
    $overall = trim((string)($parsed['overall'] ?? ''));
    if (empty($points) && $overall === '') return null;
    return ['points' => array_slice($points, 0, 12), 'overall' => mb_substr($overall, 0, 800)];
}

// summary.json が無ければ生成してキャッシュ。force で再生成。成功で true。
function pr_autocache_summary($uuid, $force = false, $by = 'auto') {
    $cache = pr_su_meta_dir() . $uuid . '.summary.json';
    if (!$force && is_file($cache)) return true;
    $s = pr_build_summary($uuid);
    if (!is_array($s)) return false;
    $s['generated'] = gmdate('c');
    $s['by'] = $by;
    $tmp = $cache . '.tmp' . getmypid();
    if (@file_put_contents($tmp, json_encode($s, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), LOCK_EX) !== false) {
        if (!@rename($tmp, $cache)) @unlink($tmp);
    }
    return is_file($cache);
}
