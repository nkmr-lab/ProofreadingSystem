<?php
header('Content-Type: application/json');

// nkmr SSO: サーバ保存（アップロード）はログイン必須。閲覧(GET)は従来どおり公開。
require_once __DIR__ . '/nkmrauth.php';
require_once __DIR__ . '/pr_util.php';   // is_valid_uuid（transcribe.php と共用）
function require_login() {
    $id = nkmrauth_identity();          // リダイレクトせず身元だけ確認
    if (!$id) {
        http_response_code(401);
        echo json_encode(['status' => 'error', 'message' => 'ログインが必要です（中村研アカウントでログインしてください）'], JSON_UNESCAPED_SLASHES);
        exit;
    }
    return $id;
}

$targetDir = __DIR__ . "/files/"; // 絶対パス推奨
if (!is_dir($targetDir)) {
    mkdir($targetDir, 0755, true);
}

const MAX_JSON_BYTES  = 10_000_000;   // 10MB
const MAX_PDF_BYTES   = 50_000_000;   // 50MB
const MAX_AUDIO_BYTES = 100_000_000;  // 100MB（必要に応じて）
// AudioWorklet録音の逐次追記（生PCM s16le mono）。24kHz×2byte×30分 ≈ 86MB なので余裕をみて200MB。
const MAX_PCM_BYTES   = 200_000_000;
const INGEST_RATE     = 24000;        // audioWorklet.js / audioCapture.js の OUT_RATE と一致

function json_error($msg, $code = 400) {
    http_response_code($code);
    echo json_encode(['status' => 'error', 'message' => $msg], JSON_UNESCAPED_SLASHES);
    exit;
}

function generateUUIDv4() {
    $data = random_bytes(16);
    $data[6] = chr((ord($data[6]) & 0x0f) | 0x40);
    $data[8] = chr((ord($data[8]) & 0x3f) | 0x80);
    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
}

// is_valid_uuid() は pr_util.php に集約（transcribe.php と共用）。

function safe_path($dir, $uuid, $ext) {
    // uuidチェック済みを前提。パストラバーサルを完全に殺す
    return $dir . $uuid . '.' . $ext;
}

function file_exists_for_uuid($dir, $uuid) {
    return file_exists(safe_path($dir, $uuid, 'pdf'));
}

// 所有者メタは Web 非公開の meta/ に置く（files/ は直アクセス可なのでメール流出を防ぐ）。
function meta_dir() {
    $d = __DIR__ . '/meta/';
    if (!is_dir($d)) {
        @mkdir($d, 0755, true);
        @file_put_contents($d . '.htaccess', "Require all denied\n");
    }
    return $d;
}
function owner_path($uuid) { return meta_dir() . $uuid . '.json'; }
// メタ書き込み：一時ファイル→rename（meta/ は777なので所有者が違っても置換できる）。
// CLI(nakamura)とWeb(apache)が混在してもお互いのファイルを上書きできるようにする。
function meta_put($path, $content) {
    $tmp = $path . '.tmp' . getmypid();
    if (@file_put_contents($tmp, $content, LOCK_EX) === false) return false;
    if (@rename($tmp, $path)) return true;
    @unlink($tmp);
    return false;
}
function read_owner($uuid) {
    $p = owner_path($uuid);
    if (!is_file($p)) return null;
    $j = json_decode(@file_get_contents($p), true);
    return is_array($j) ? $j : null;
}
function write_owner($uuid, $me, $title = '') {
    meta_put(owner_path($uuid), json_encode([
        'email'   => $me['email'] ?? '',
        'name'    => $me['name'] ?? '',
        'title'   => $title,
        'created' => gmdate('c'),
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
}
// 削除可否：ログイン中 && (自分が所有者 || 所有者未記録の旧データ)。
function can_delete($uuid, $me) {
    if (!$me) return false;
    $o = read_owner($uuid);
    if (!$o) return true;   // 所有者未記録（旧データ）はログインしていれば可
    // メール比較は is_owner(pr_access.php) に集約＝大文字小文字・前後空白を正規化。
    // 旧実装は生メールの hash_equals で、セッション毎にメールの大小表記が揺れると
    // 本人なのに自分の校正を削除できない事故が起きうるため合わせる。
    return is_owner($o, $me);
}
// uuid に紐づく全ファイルを削除。
// files/ 側（原稿/校正PDF・録音・クリーン音声・注釈）と meta/ 側（所有者メタ・
// 文字起こし/査読の各キャッシュ）を漏れなく消す。消し残すと files/ に孤児
// （特に .clean.m4a は元音が消えた後はワーカーも再生成しないため永久に残る）や
// meta/ にメール入りキャッシュが残るため、ここで一箇所に集約する。
function delete_uuid_files($dir, $uuid) {
    // files/ 側：拡張子ベタ置き（m4a の派生 .clean.m4a、録音組み立て前の .pcm も忘れず）
    foreach (['pdf', 'json', 'm4a', 'clean.m4a', 'pcm'] as $ext) {
        $p = $dir . $uuid . '.' . $ext;
        if (is_file($p)) @unlink($p);
    }
    // meta/ 側：所有者メタ＋文字起こし/査読キャッシュ（whisper・gpt・review）
    $metaDir = meta_dir();
    foreach (['json', 'whisper.json', 'gpt.json', 'review.json', 'summary.json'] as $ext) {
        $p = $metaDir . $uuid . '.' . $ext;
        if (is_file($p)) @unlink($p);
    }
}

// 共通ヘルパーは別ファイルへ集約（見通しと再利用のため）
require_once __DIR__ . '/config_util.php';   // local_config()
require_once __DIR__ . '/pr_access.php';      // is_owner / review_share_settings / can_view_review / is_requested_reviewer
require_once __DIR__ . '/labpay.php';         // inreview_* / handle_mark_in_review / notify_labpay / read_pr_secret / verify_pr_secret
require_once __DIR__ . '/summary_util.php';   // pr_build_summary()（まとめ生成の1ソース）

// uuid の音声収録の長さ(秒)を返す。m4aが無ければ null。
// MediaRecorderのm4aはfragmented MP4でmvhdに尺が入らないため、ffprobeで実測する。
// 録音尺は不変なので、初回だけ測って所有者meta($o['audio_dur'])にキャッシュし、以後は即返す。
// $o は呼び出し側で復号済みの当該metaの配列（キャッシュ読み書きに使う）。
function audio_duration_sec($filesDir, $u, $o = null) {
    $p = $filesDir . $u . '.m4a';
    if (!is_file($p)) return null;
    if (is_array($o) && isset($o['audio_dur']) && is_numeric($o['audio_dur'])) {
        return (int)$o['audio_dur'];
    }
    $out = @shell_exec('/usr/bin/ffprobe -v error -show_entries format=duration -of default=nk=1:nw=1 ' . escapeshellarg($p));
    $sec = is_string($out) ? (float)trim($out) : 0.0;
    $val = $sec > 0 ? (int)round($sec) : null;
    if ($val !== null && is_array($o)) {   // metaへキャッシュ（他フィールドは温存）
        $o['audio_dur'] = $val;
        @meta_put(owner_path($u), json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    }
    return $val;
}

// meta/ の所有者メタを順に読み出すジェネレータ。各 {uuid}.json を1回だけ decode し [uuid, $o] を返す。
// list_my_reviews / list_requests_* / list_shared_reviews で重複していた
// 「scandir＋uuid判定＋json_decode＋配列チェック」の定型を一箇所に集約する
// （絞り込みと出力整形は各関数側に残す＝挙動は不変）。
function iter_owner_metas() {
    $metaDir = meta_dir();
    foreach (@scandir($metaDir) ?: [] as $fn) {
        if (!preg_match('/^([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/i', $fn, $m)) continue;
        $o = json_decode(@file_get_contents($metaDir . $fn), true);
        if (!is_array($o)) continue;
        yield [$m[1], $o];
    }
}

// 現在のユーザーが所有する校正の一覧（新しい順）。meta/{uuid}.json を走査。
function list_my_reviews($filesDir, $me) {
    $meEmail = strtolower(trim($me['email'] ?? ''));
    if ($meEmail === '') return [];
    $items = [];
    foreach (iter_owner_metas() as [$u, $o]) {
        if (strtolower(trim($o['email'] ?? '')) !== $meEmail) continue;
        if (isset($o['review_request'])) continue;   // 依頼の原稿は履歴でなく「依頼したチェック」へ
        if (!empty($o['received_src'])) continue;     // LabPayから受領した原稿のコピーは履歴に出さない
        if (!is_file($filesDir . $u . '.pdf')) continue;   // 実体が無いものは除外
        $items[] = [
            'uuid'    => $u,
            'title'   => $o['title'] ?? '',
            'created' => $o['created'] ?? '',
            'hasAudio'=> is_file($filesDir . $u . '.m4a'),
            'durationSec' => audio_duration_sec($filesDir, $u, $o),   // 音声収録の長さ（履歴表示用）
        ];
    }
    usort($items, fn($a, $b) => strcmp($b['created'], $a['created']));
    return $items;
}

// 結果uuidのチェックまとめ（summary.json）を読む。無ければ null。
function read_summary_points($uuid) {
    if (!is_valid_uuid($uuid)) return null;
    $f = meta_dir() . $uuid . '.summary.json';
    if (!is_file($f)) return null;
    $d = json_decode(@file_get_contents($f), true);
    if (!is_array($d)) return null;
    return [
        'points'    => array_values(array_filter((array)($d['points'] ?? []), 'is_string')),
        'overall'   => (string)($d['overall'] ?? ''),
        'generated' => (string)($d['generated'] ?? ''),
    ];
}

// 依頼したチェック一覧（自分が作成した review_request）。各レビュアーの状態付き。
function list_requests_out($filesDir, $me) {
    $meEmail = strtolower(trim($me['email'] ?? ''));
    if ($meEmail === '') return [];
    $items = [];
    foreach (iter_owner_metas() as [$u, $o]) {
        if (!isset($o['review_request'])) continue;
        if (strtolower(trim($o['email'] ?? '')) !== $meEmail) continue;
        if (!is_file($filesDir . $u . '.pdf')) continue;
        $rr = $o['review_request'];
        $reviewers = [];
        foreach (($rr['reviewers'] ?? []) as $user => $r) {
            $reviewers[] = ['user' => $user, 'name' => $r['name'] ?? $user, 'status' => $r['status'] ?? 'pending', 'result_uuid' => $r['result_uuid'] ?? null, 'at' => $r['at'] ?? null];   // at=返ってきた日時(research.nkmr.io が読む)
        }
        $items[] = ['uuid' => $u, 'title' => $o['title'] ?? '', 'message' => $rr['message'] ?? '', 'created' => $rr['created'] ?? ($o['created'] ?? ''), 'reviewers' => $reviewers];
    }
    usort($items, fn($a, $b) => strcmp($b['created'], $a['created']));
    return $items;
}

// 自分に来ている未対応のチェック依頼。
function list_requests_in($filesDir, $me) {
    $meUser  = $me['user'] ?? '';
    $meEmail = strtolower(trim($me['email'] ?? ''));
    if ($meUser === '') return [];
    $items = [];
    foreach (iter_owner_metas() as [$u, $o]) {
        if (!isset($o['review_request'])) continue;
        if (strtolower(trim($o['email'] ?? '')) === $meEmail) continue;   // 自分の依頼は out 側
        $rv = $o['review_request']['reviewers'][$meUser] ?? null;
        if (!is_array($rv)) continue;
        if (!is_file($filesDir . $u . '.pdf')) continue;
        $items[] = [
            'uuid'      => $u,
            'title'     => $o['title'] ?? '',
            'requester' => $o['name'] ?? '',
            'message'   => $o['review_request']['message'] ?? '',
            'status'    => $rv['status'] ?? 'pending',
            'result_uuid' => $rv['result_uuid'] ?? null,
            'created'   => $o['review_request']['created'] ?? ($o['created'] ?? ''),
            'size'      => @filesize($filesDir . $u . '.pdf') ?: null,   // 同一原稿の判別用
        ];
    }
    usort($items, fn($a, $b) => strcmp($b['created'], $a['created']));
    return $items;
}

// 現在のユーザーに共有された（recipients に含まれる）校正の一覧。自分所有は除外。
function list_shared_reviews($filesDir, $me) {
    $meUser  = $me['user'] ?? '';
    $meEmail = strtolower(trim($me['email'] ?? ''));
    if ($meUser === '') return [];
    $items = [];
    foreach (iter_owner_metas() as [$u, $o]) {
        $recips = is_array($o['recipients'] ?? null) ? $o['recipients'] : [];
        if (!in_array($meUser, $recips, true)) continue;
        if (strtolower(trim($o['email'] ?? '')) === $meEmail) continue;   // 自分所有は items 側
        if (!is_file($filesDir . $u . '.pdf')) continue;
        $items[] = [
            'uuid'    => $u,
            'title'   => $o['title'] ?? '',
            'created' => $o['created'] ?? '',
            'owner'   => $o['name'] ?? '',
            'hasAudio'=> is_file($filesDir . $u . '.m4a'),
            'durationSec' => audio_duration_sec($filesDir, $u, $o),   // 音声収録の長さ（履歴表示用）
        ];
    }
    usort($items, fn($a, $b) => strcmp($b['created'], $a['created']));
    return $items;
}

// OpenAI キー（サーバのみの config.local.php）
function read_openai_key() {
    return local_config()['openai_key'] ?? '';
}

// OpenAI Chat Completions への POST。[httpコード, 本文] を返す（タイトル抽出・AI査読で共用）。
function openai_chat($payload, $timeout = 60) {
    $key = read_openai_key();
    if ($key === '') return [500, '{"error":"no key"}'];
    $ch = curl_init('https://api.openai.com/v1/chat/completions');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $key, 'Content-Type: application/json'],
        CURLOPT_POSTFIELDS => json_encode($payload, JSON_UNESCAPED_UNICODE),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => $timeout,
    ]);
    $resp = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$code, (string)$resp];
}

// ---- LabResearch(research.nkmr.io) の AI 原稿チェック/査読へ“代行で”回すための bridge ----
// pr と research は同一マシン(133.125.33.6)なので、既定で 127.0.0.1 へ向ける(外に出ない)。
// 共有シークレットだけ config.local.php の research_bridge_secret に置く（未設定なら機能OFF）。
// 受け口は research 側 lib/lab/handlers/bridge.php（caller_email の人として実行・その人に課金）。
function research_bridge_cfg() {
    $c = local_config();
    return [
        'url'     => rtrim((string)($c['research_bridge_url'] ?? 'https://research.nkmr.io/app/api/bridge'), '/'),
        'resolve' => array_key_exists('research_bridge_resolve', $c) ? (string)$c['research_bridge_resolve'] : 'research.nkmr.io:443:127.0.0.1',
        'secret'  => (string)($c['research_bridge_secret'] ?? ''),
    ];
}
// bridge を叩く。$postFields が配列なら multipart POST(CURLFile可)、null なら GET($query)。
// 返り [httpコード, 連想配列 or null]。
function research_bridge_call($path, $postFields = null, $query = []) {
    $cfg = research_bridge_cfg();
    if ($cfg['secret'] === '') return [0, ['error' => ['message' => 'LabResearch連携がまだ設定されていません（research_bridge_secret 未設定）']]];
    $url = $cfg['url'] . '/' . ltrim($path, '/');
    if ($query) $url .= '?' . http_build_query($query);
    $ch = curl_init($url);
    $opt = [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => 30,
        CURLOPT_HTTPHEADER     => ['X-PR-Bridge-Secret: ' . $cfg['secret']],
    ];
    if ($cfg['resolve'] !== '') $opt[CURLOPT_RESOLVE] = [$cfg['resolve']];
    if (is_array($postFields)) { $opt[CURLOPT_POST] = true; $opt[CURLOPT_POSTFIELDS] = $postFields; }
    curl_setopt_array($ch, $opt);
    $resp = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    $j = is_string($resp) ? json_decode($resp, true) : null;
    return [$code, is_array($j) ? $j : null];
}
// AI下読みの記録サイドカー meta/<uuid>.precheck.json（レビュアごと・種類ごとに1件）。
function precheck_path($uuid) { return meta_dir() . $uuid . '.precheck.json'; }
function read_precheck($uuid) {
    $p = precheck_path($uuid);
    if (!is_file($p)) return [];
    $j = json_decode(@file_get_contents($p), true);
    return is_array($j) ? $j : [];
}

// pr内依頼のイベントを LabPay の汎用通知受け口 /api/incoming-notify へ送る（LabPay v1434）。
// LabPay側で in-app通知／本人Slack DM／#labpay ブロードキャストを行う。
// 送信先URLと Bearer シークレットは config.local.php の labpay_event_url / labpay_event_secret。
// 未設定なら何もしない。サーバ間POSTでCORS無関係・best-effort（失敗しても本処理は止めない）。
// notify_labpay() は labpay.php に移動

function pdf_to_text($pdfPath) {
    if (!is_file($pdfPath)) return '';
    $out = @shell_exec('/usr/bin/pdftotext -enc UTF-8 -q ' . escapeshellarg($pdfPath) . ' - 2>/dev/null');
    return is_string($out) ? trim($out) : '';
}

// 所有者meta のタイトルだけ更新（他フィールドは温存）
function update_owner_title($uuid, $title) {
    $p = owner_path($uuid);
    $o = is_file($p) ? json_decode(@file_get_contents($p), true) : null;
    if (!is_array($o)) $o = [];
    $o['title'] = $title;
    meta_put($p, json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
}

// 1ページ目テキストから文書タイトルを抽出（失敗時は空文字）
function openai_extract_title($text) {
    $text = trim((string)$text);
    if ($text === '') return '';

    list($code, $resp) = openai_chat([
        'model'       => 'gpt-4o-mini',
        'temperature' => 0,
        'max_tokens'  => 80,
        'messages'    => [
            ['role' => 'system', 'content' => 'あなたは文書のメタデータ抽出器です。与えられた1ページ目のテキストから、その文書（論文・レポート等）のタイトルだけを1行で返してください。前置き・引用符・説明は不要。タイトルが判別できなければ空文字を返してください。'],
            ['role' => 'user', 'content' => mb_substr($text, 0, 4000)],
        ],
    ], 30);
    if ($code < 200 || $code >= 300) return '';

    $d = json_decode($resp, true);
    $t = $d['choices'][0]['message']['content'] ?? '';
    $t = trim(preg_replace('/\s+/u', ' ', (string)$t));
    // 前後の引用符・括弧・空白を除去。※ trim() はバイト単位なので全角文字を壊す
    //   （例: 先頭「デ」E3 83 87 の E3 が剥がれ ??化）。Unicode 安全に preg_replace(/u) で。
    $t = preg_replace('/^[\s"\'“”「」『』（）()　]+|[\s"\'“”「」『』（）()　]+$/u', '', $t);
    return mb_substr($t, 0, 200);
}

// 所有者metaの一部フィールドだけ更新（他は温存）。CLI/Web混在でも置換できる meta_put を使う。
function owner_merge($uuid, array $patch) {
    $p = owner_path($uuid);
    $o = is_file($p) ? json_decode(@file_get_contents($p), true) : null;
    if (!is_array($o)) $o = [];
    foreach ($patch as $k => $v) $o[$k] = $v;
    meta_put($p, json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    return $o;
}

// PDFの1ページ目だけテキスト抽出（タイトル/著者の抽出用）。
function pdf_first_page_text($pdfPath) {
    if (!is_file($pdfPath)) return '';
    $out = @shell_exec('/usr/bin/pdftotext -enc UTF-8 -q -l 1 ' . escapeshellarg($pdfPath) . ' - 2>/dev/null');
    return is_string($out) ? trim($out) : '';
}

// 1ページ目テキストから著者名を抽出（失敗時は空文字）。タイトル抽出と同じ gpt-4o-mini。
function openai_extract_author($text) {
    $text = trim((string)$text);
    if ($text === '') return '';
    list($code, $resp) = openai_chat([
        'model'       => 'gpt-4o-mini',
        'temperature' => 0,
        'max_tokens'  => 120,
        'messages'    => [
            ['role' => 'system', 'content' => 'あなたは文書のメタデータ抽出器です。与えられた論文1ページ目のテキストから、著者名だけを返してください。複数いれば「、」で区切る。所属・メール・前置き・説明・引用符は不要。著者が判別できなければ空文字を返してください。'],
            ['role' => 'user', 'content' => mb_substr($text, 0, 4000)],
        ],
    ], 30);
    if ($code < 200 || $code >= 300) return '';
    $d = json_decode($resp, true);
    $a = $d['choices'][0]['message']['content'] ?? '';
    $a = trim(preg_replace('/\s+/u', ' ', (string)$a));
    $a = preg_replace('/^[\s"\'“”「」『』（）()　]+|[\s"\'“”「」『』（）()　]+$/u', '', $a);
    return mb_substr($a, 0, 120);
}

// 文字起こし(whisper生キャッシュ)から、校正で何を指摘したかの短い要約を作る（失敗時は空文字）。
function build_share_summary($uuid) {
    $raw = meta_dir() . $uuid . '.whisper.json';
    if (!is_file($raw)) return '';
    $j = json_decode(@file_get_contents($raw), true);
    $segs = is_array($j) && is_array($j['segments'] ?? null) ? $j['segments'] : [];
    $text = '';
    foreach ($segs as $s) { $t = trim((string)($s['text'] ?? '')); if ($t !== '') $text .= $t . ' '; }
    $text = trim($text);
    if ($text === '') return '';
    list($code, $resp) = openai_chat([
        'model'       => 'gpt-4o-mini',
        'temperature' => 0.2,
        'max_tokens'  => 220,
        'messages'    => [
            ['role' => 'system', 'content' => 'これは論文の校正（添削）を口頭で述べた録音の文字起こしです。チェック者が何を指摘・助言したかの要点を、日本語で1〜2文（最大100字程度）にまとめてください。前置き・箇条書き・引用符は不要。'],
            ['role' => 'user', 'content' => mb_substr($text, 0, 12000)],
        ],
    ], 40);
    if ($code < 200 || $code >= 300) return '';
    $d = json_decode($resp, true);
    $sum = trim((string)($d['choices'][0]['message']['content'] ?? ''));
    $sum = preg_replace('/\s+/u', ' ', $sum);
    return mb_substr($sum, 0, 300);
}

// 文字起こし(whisper生キャッシュ)から「チェックのまとめ」を作る。
//   = チェック者が何を指摘・助言したかの要点(配列)＋全体のひとこと所感。失敗時は null。
//   依頼者が後で見返せるよう、対面MTGのまとめ風に軽くまとめる（gpt-4o-mini）。
// まとめ生成は summary_util.php に一本化（transcribe.php の自動生成・backfill と同じロジック）。
function build_check_summary_review($uuid) {
    return pr_build_summary($uuid);
}

function sniff_pdf($tmpPath) {
    $fh = fopen($tmpPath, 'rb');
    if (!$fh) return false;
    $head = fread($fh, 5);
    fclose($fh);
    return $head === "%PDF-";
}

function finfo_mime($tmpPath) {
    $finfo = new finfo(FILEINFO_MIME_TYPE);
    return $finfo->file($tmpPath) ?: '';
}

function require_same_origin_if_possible() {
    // Origin ヘッダがあるリクエスト(主にPOST)だけ検査。取れないケース(GET等)は通す。
    if (!empty($_SERVER['HTTP_ORIGIN'])) {
        $origin = $_SERVER['HTTP_ORIGIN'];
        $host = (isset($_SERVER['HTTPS']) ? 'https://' : 'http://') . ($_SERVER['HTTP_HOST'] ?? '');
        // ★scheme+host(+port) の完全一致で判定する。
        //   旧実装は stripos($origin,$host)!==0 の前方一致で、
        //   https://pr.nkmr.io.evil.com のような偽装オリジンを素通しさせていた。
        if (strcasecmp($origin, $host) !== 0) {
            json_error('Forbidden origin', 403);
        }
    }
}

require_same_origin_if_possible();

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'POST') {

    // ---- 1) JSON保存（raw JSON: {uuid, data}）----
    $contentType = $_SERVER['CONTENT_TYPE'] ?? '';
    if (stripos($contentType, 'application/json') !== false) {
        $raw = file_get_contents('php://input', false, null, 0, MAX_JSON_BYTES + 1);
        if ($raw === false) json_error('Failed to read request body');
        if (strlen($raw) > MAX_JSON_BYTES) json_error('JSON too large');

        $input = json_decode($raw, true);
        if (!is_array($input)) json_error('Invalid JSON payload');

        // ---- Phase1: LabPay→pr 受諾通知（サーバ間・X-PR-Secret 認証・ログイン不要）----
        if (($input['action'] ?? '') === 'mark_in_review') {
            handle_mark_in_review($input);
            exit;
        }

        $me = require_login();   // 以降のアクションはログイン必須

        // ---- 1a) 削除（{action:'delete', uuid}）----
        if (($input['action'] ?? '') === 'delete') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            if (!can_delete($uuid, $me)) json_error('削除する権限がありません（作成者のみ削除できます）', 403);
            delete_uuid_files($targetDir, $uuid);
            echo json_encode(['status' => 'success']);
            exit;
        }

        // ---- 1c) 共有相手の設定（{action:'recipients', uuid, recipients:[username]}）----
        if (($input['action'] ?? '') === 'recipients') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            $owner = read_owner($uuid);
            if (!is_owner($owner, $me)) json_error('作成者のみ設定できます', 403);

            $clean = [];
            foreach ((array)($input['recipients'] ?? []) as $r) {
                $r = trim((string)$r);
                if ($r !== '' && preg_match('/^[A-Za-z0-9_.-]{1,64}$/', $r)) $clean[] = $r;
            }
            $clean = array_values(array_unique($clean));
            $restricted = !empty($input['restricted']);
            if (empty($clean)) $restricted = false;   // 相手指定なし＝公開
            $owner['recipients'] = $clean;
            $owner['restricted'] = $restricted;
            meta_put(owner_path($uuid), json_encode($owner, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            echo json_encode(['status' => 'success', 'recipients' => $clean, 'restricted' => $restricted], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1d) チェック依頼を作成（{action:'request_create', uuid, reviewers:[{user,name}], message}）----
        //   uuid = アップロード済みの原稿PDF。owner(=依頼者)だけが設定できる。
        if (($input['action'] ?? '') === 'request_create') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            $owner = read_owner($uuid);
            if (!is_owner($owner, $me)) json_error('原稿のアップロード者のみ依頼できます', 403);

            $reviewers = [];
            foreach ((array)($input['reviewers'] ?? []) as $r) {
                $user = trim((string)($r['user'] ?? ''));
                $name = trim((string)($r['name'] ?? $user));
                if ($user === '' || !preg_match('/^[A-Za-z0-9_.-]{1,64}$/', $user)) continue;
                if ($user === ($me['user'] ?? '')) continue;   // 自分は除外
                $reviewers[$user] = ['name' => mb_substr($name, 0, 60), 'status' => 'pending', 'result_uuid' => null];
            }
            if (empty($reviewers)) json_error('チェックしてもらう相手を1人以上選んでください', 400);

            $owner['review_request'] = [
                'message'   => mb_substr(trim((string)($input['message'] ?? '')), 0, 500),
                'reviewers' => $reviewers,
                'created'   => gmdate('c'),
            ];
            meta_put(owner_path($uuid), json_encode($owner, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            // 「誰が誰に依頼したか」を LabPay 経由で通知（pr内依頼のみ）。
            // LabPay の /api/incoming-notify は to_names（名前）で宛先を解決してくれる
            // （本人の通知タブに未読バッジ＋Slack DM、さらに #labpay へ1通ブロードキャスト）。
            // pr は SSO 名簿の「名前」を持つので、メールを知らなくても各レビュアー本人へ届く。
            // 同姓同名で複数ヒットした相手は誤爆防止で LabPay 側が skipped に積む。
            $reqName = trim((string)($me['name'] ?? $me['user'] ?? '')); if ($reqName === '') $reqName = '依頼者';
            $revNameList = array_values(array_filter(
                array_map(fn($r) => trim((string)($r['name'] ?? '')), $reviewers),
                fn($x) => $x !== ''
            ));
            $docTitle = trim((string)($owner['title'] ?? '')); if ($docTitle === '') $docTitle = '(無題のPDF)';
            // #labpay は全員が見るので、誰宛てかを必ず入れる（無いと見た人が自分宛てだと思う）
            $revText = implode('、', array_map(fn($n) => "{$n} さん", $revNameList));
            notify_labpay([
                'source'        => 'pr.nkmr.io',
                'to_names'      => $revNameList,   // 各レビュアー本人へ（通知タブ＋Slack DM）
                'body'          => "📝 {$reqName} さんから {$revText}への原稿チェック依頼:「{$docTitle}」\n→ https://pr.nkmr.io/{$uuid}",
                'slack_channel' => '#labpay',
            ]);
            echo json_encode(['status' => 'success', 'uuid' => $uuid, 'count' => count($reviewers)], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1e) 依頼のチェック完了を記録（{action:'request_done', uuid(依頼の原稿), result_uuid(自分の校正)}）----
        if (($input['action'] ?? '') === 'request_done') {
            $uuid = $input['uuid'] ?? '';
            $result = $input['result_uuid'] ?? '';
            if (!is_valid_uuid($uuid) || !is_valid_uuid($result)) json_error('Invalid uuid');
            $o = read_owner($uuid);
            if (!is_array($o) || !isset($o['review_request'])) json_error('依頼が見つかりません', 404);
            $meUser = $me['user'] ?? '';
            if (!isset($o['review_request']['reviewers'][$meUser])) json_error('あなたはこの依頼の対象ではありません', 403);
            if (!is_file($targetDir . $result . '.pdf')) json_error('結果の校正が見つかりません', 404);
            $o['review_request']['reviewers'][$meUser]['status'] = 'done';
            $o['review_request']['reviewers'][$meUser]['result_uuid'] = $result;
            $o['review_request']['reviewers'][$meUser]['at'] = gmdate('c');
            meta_put(owner_path($uuid), json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            // 「誰が誰の原稿を完了したか」を LabPay → 依頼者本人へ(in-app/DM)＋#labpay へ（pr内依頼のみ）。
            // 依頼者＝原稿所有者。メールを持っていれば to_emails で正確に、無ければ to_names（名前）で解決。
            $reqEmail = trim((string)($o['email'] ?? ''));
            $reqName  = trim((string)($o['name'] ?? '')); if ($reqName === '') $reqName = '依頼者';
            $revName  = trim((string)($me['name'] ?? $me['user'] ?? '')); if ($revName === '') $revName = 'レビュアー';
            $docTitle = trim((string)($o['title'] ?? '')); if ($docTitle === '') $docTitle = '(無題のPDF)';
            $donePayload = [
                'source'        => 'pr.nkmr.io',
                'body'          => "✅ {$revName} さんが {$reqName} さんから依頼された原稿『{$docTitle}』をチェックしました\n→ https://pr.nkmr.io/{$result}",
                'slack_channel' => '#labpay',
            ];
            if ($reqEmail !== '') $donePayload['to_emails'] = [$reqEmail];   // メールがあれば正確に本人へ
            else                  $donePayload['to_names']  = [$reqName];    // 無ければ名前で解決（同姓同名は LabPay が skip）
            notify_labpay($donePayload);
            echo json_encode(['status' => 'success']);
            exit;
        }

        // ---- 1e') 自分宛ての依頼を一覧から削除（{action:'request_dismiss', uuid}）----
        //   被依頼者が「未完了の自分の分」だけを明示的に取り下げる（他のレビュアーや原稿は残す）。
        if (($input['action'] ?? '') === 'request_dismiss') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            $o = read_owner($uuid);
            if (!is_array($o) || !isset($o['review_request'])) json_error('依頼が見つかりません', 404);
            $meUser = $me['user'] ?? '';
            if ($meUser === '' || !isset($o['review_request']['reviewers'][$meUser])) {
                json_error('あなたはこの依頼の対象ではありません', 403);
            }
            if (($o['review_request']['reviewers'][$meUser]['status'] ?? 'pending') === 'done') {
                json_error('完了済みの依頼は削除できません', 400);
            }
            unset($o['review_request']['reviewers'][$meUser]);
            meta_put(owner_path($uuid), json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            echo json_encode(['status' => 'success']);
            exit;
        }

        // ---- 1e'') 自分が出した依頼の取り下げ（{action:'request_cancel', uuid}）----
        //   依頼者（＝原稿のアップロード者）だけが、その原稿の依頼ごと取り下げる（review_request を外す）。
        if (($input['action'] ?? '') === 'request_cancel') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            $o = read_owner($uuid);
            if (!is_array($o)) json_error('依頼が見つかりません', 404);
            if (!is_owner($o, $me)) json_error('依頼者のみ取り下げできます', 403);
            if (isset($o['review_request'])) {
                unset($o['review_request']);
                meta_put(owner_path($uuid), json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            }
            echo json_encode(['status' => 'success']);
            exit;
        }

        // ---- 1e''') 届いた依頼を LabResearch の AI 原稿チェック/査読へ“代行で”回す ----
        //   {action:'research_precheck', uuid(依頼の原稿), tool:'resume'|'paper', model?, target_venue?, strictness?}
        //   押した本人(=レビュア)の LabResearch アカウントで実行し、その人のポイントで課金される。
        //   結果は本人の LabResearch に残り、pr にも取り込んで依頼者・レビュア双方が見られる。
        if (($input['action'] ?? '') === 'research_precheck') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            $o = read_owner($uuid);
            if (!is_array($o) || !isset($o['review_request'])) json_error('依頼が見つかりません', 404);
            $meUser = $me['user'] ?? '';
            if ($meUser === '' || !isset($o['review_request']['reviewers'][$meUser])) {
                json_error('この依頼のレビュアだけが AI 下読みを頼めます', 403);
            }
            $pdf = $targetDir . $uuid . '.pdf';
            if (!is_file($pdf)) json_error('原稿PDFが見つかりません', 404);
            $callerEmail = strtolower(trim((string)($me['email'] ?? '')));
            if ($callerEmail === '') json_error('あなたのメールが取得できませんでした（LabResearch連携に必要）', 400);
            $tool  = (($input['tool'] ?? 'resume') === 'paper') ? 'paper' : 'resume';
            $title = mb_substr(trim((string)($o['title'] ?? '')), 0, 200); if ($title === '') $title = '(無題のPDF)';

            $fields = [
                'caller_email' => $callerEmail,
                'tool'         => $tool,
                'title'        => $title,
                'file'         => new CURLFile($pdf, 'application/pdf', $title . '.pdf'),
            ];
            if (!empty($input['model'])) $fields['model'] = (string)$input['model'];
            if ($tool === 'paper') {
                if (!empty($input['target_venue'])) $fields['target_venue'] = mb_substr((string)$input['target_venue'], 0, 200);
                if (!empty($input['strictness']))   $fields['strictness']   = (string)$input['strictness'];
            }

            list($code, $j) = research_bridge_call('check', $fields);
            if ($code !== 200 || !is_array($j) || empty($j['ok'])) {
                $msg = (is_array($j) && isset($j['error']['message'])) ? (string)$j['error']['message'] : ('LabResearch に送れませんでした (HTTP ' . $code . ')');
                json_error($msg, ($code >= 400 && $code < 600) ? $code : 502);
            }

            $list = read_precheck($uuid);
            $existed = false;
            foreach ($list as $r0) { if (($r0['by_user'] ?? '') === $meUser && ($r0['tool'] ?? '') === $tool) { $existed = true; break; } }
            $rec = [
                'research_id' => (int)($j['id'] ?? 0),
                'tool'        => $tool,
                'share_token' => (string)($j['share_token'] ?? ''),
                'model'       => (string)($j['model'] ?? ($input['model'] ?? '')),
                'by_user'     => $meUser,
                'by_name'     => trim((string)($me['name'] ?? $meUser)),
                'at'          => gmdate('c'),
                'status'      => (string)($j['status'] ?? 'pending'),
            ];
            // 同じ人・同じ種類の古い記録は置き換える（押し直しは最新だけ残す）
            $list = array_values(array_filter($list, fn($r) => !((($r['by_user'] ?? '') === $meUser) && (($r['tool'] ?? '') === $tool))));
            $list[] = $rec;
            meta_put(precheck_path($uuid), json_encode($list, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));

            // 依頼者(学生)本人へ「AI下読みを回した」ことを通知（初回のみ・best-effort）
            if (!$existed) {
                $reqEmail = trim((string)($o['email'] ?? ''));
                $reqName  = trim((string)($o['name'] ?? '')); if ($reqName === '') $reqName = '依頼者';
                $toolLabel = ($tool === 'paper') ? 'AI論文査読' : 'AI原稿チェック';
                $np = [
                    'source' => 'pr.nkmr.io',
                    'body'   => "🤖 {$rec['by_name']} さんが「{$title}」に {$toolLabel} を回しました。数分で結果が出ます → https://pr.nkmr.io/{$uuid}",
                    'slack_channel' => '#labpay',
                ];
                if ($reqEmail !== '') $np['to_emails'] = [$reqEmail]; else $np['to_names'] = [$reqName];
                notify_labpay($np);
            }

            echo json_encode(['status' => 'success', 'precheck' => $rec], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1f) 作業中タスク完了（{action:'inreview_done', key}）＝結果返却後に一覧から消す ----
        if (($input['action'] ?? '') === 'inreview_done') {
            $key = (string)($input['key'] ?? '');
            $t = get_inreview($key, $me);   // 本人のタスクのみ
            if ($t) {
                if (!empty($t['source_pdf_uuid'])) delete_uuid_files($targetDir, $t['source_pdf_uuid']);   // 受領コピー掃除
                @unlink(inreview_dir() . $key . '.json');
            }
            echo json_encode(['status' => 'success']);
            exit;
        }

        // ---- 1f') LabPay結果コールバックのサーバ中継（{action:'review_callback', cb, cbt, resultUrl}）----
        //   ブラウザから pay.nkmr.io へ直接POSTすると CORS で弾かれるため、pr のサーバから中継する。
        if (($input['action'] ?? '') === 'review_callback') {
            $cb = trim((string)($input['cb'] ?? ''));
            $cbt = trim((string)($input['cbt'] ?? ''));
            $resultUrl = trim((string)($input['resultUrl'] ?? ''));
            if (strtolower((string)parse_url($cb, PHP_URL_HOST)) !== 'pay.nkmr.io') json_error('invalid cb host', 400);
            if ($cbt === '' || $resultUrl === '') json_error('missing cbt/resultUrl', 400);
            $ch = curl_init($cb);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'X-Requested-With: labpay'],
                CURLOPT_POSTFIELDS => json_encode(['cbt' => $cbt, 'resultUrl' => $resultUrl], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT => 10,
                CURLOPT_CONNECTTIMEOUT => 5,
            ]);
            $resp = curl_exec($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $err  = curl_error($ch);
            curl_close($ch);
            echo json_encode(['status' => 'success', 'code' => $code, 'err' => $err, 'resp' => mb_substr((string)$resp, 0, 300)], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1g) ハンドオフ自己登録（{action:'received_register', source_pdf_uuid, cb, cbt, title, src}）----
        //   LabPayの「校閲する」で pr に来た時点で、ログイン中の本人の被依頼として登録（シークレット不要）。
        if (($input['action'] ?? '') === 'received_register') {
            $cb  = trim((string)($input['cb'] ?? ''));
            $cbt = trim((string)($input['cbt'] ?? ''));
            $src = trim((string)($input['src'] ?? ''));
            $title = mb_substr(trim((string)($input['title'] ?? '')), 0, 200);
            $srcUuid = (string)($input['source_pdf_uuid'] ?? '');
            if (strtolower((string)parse_url($cb, PHP_URL_HOST)) !== 'pay.nkmr.io') json_error('invalid cb host', 400);
            $reviewId = 0; $rrId = 0;
            if (preg_match('#/manuscript-reviews/(\d+)/reviewers/(\d+)/#', $cb, $mm)) { $reviewId = (int)$mm[1]; $rrId = (int)$mm[2]; }
            $key = ($reviewId > 0) ? ($reviewId . '_' . $rrId) : ('h' . substr(sha1($cb), 0, 15));
            if (!is_valid_uuid($srcUuid) || !is_file($targetDir . $srcUuid . '.pdf')) $srcUuid = '';
            if ($srcUuid !== '') {   // このPDFコピーは履歴に出さない印
                $so = read_owner($srcUuid);
                if (is_array($so)) { $so['received_src'] = true; meta_put(owner_path($srcUuid), json_encode($so, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)); }
            }
            // 既存タスクの古いコピーを掃除（再ハンドオフ時の重複防止）
            $existing = json_decode(@file_get_contents(inreview_dir() . $key . '.json'), true);
            if (is_array($existing) && !empty($existing['source_pdf_uuid']) && $existing['source_pdf_uuid'] !== $srcUuid) {
                delete_uuid_files($targetDir, $existing['source_pdf_uuid']);
            }
            $task = [
                'review_id' => $reviewId, 'reviewer_row_id' => $rrId,
                'reviewer_email' => $me['email'] ?? '', 'reviewer_name' => $me['name'] ?? '',
                'requester_name' => mb_substr(trim((string)($input['requester'] ?? '')), 0, 60), 'title' => $title,
                'pull_url' => $src, 'result_callback' => $cb, 'cbt' => $cbt,
                'source_pdf_uuid' => $srcUuid,
                'accepted_at' => gmdate('c'), 'created' => gmdate('c'), 'done' => false, 'via' => 'handoff',
            ];
            meta_put(inreview_dir() . $key . '.json', json_encode($task, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            echo json_encode(['status' => 'success', 'key' => $key], JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1i) チェックのまとめ生成（{action:'check_summary', uuid, force?}）＝研究室ログイン限定 ----
        //   録音の文字起こしから「何を指摘したか」を要点＋所感にまとめ、meta/{uuid}.summary.json にキャッシュ。
        if (($input['action'] ?? '') === 'check_summary') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            if (!is_file($targetDir . $uuid . '.pdf')) json_error('校正が見つかりません', 404);
            $cacheFile = meta_dir() . $uuid . '.summary.json';
            if (empty($input['force']) && is_file($cacheFile)) {
                $cached = json_decode(@file_get_contents($cacheFile), true);
                if (is_array($cached)) { echo json_encode(['status' => 'success', 'summary' => $cached, 'cached' => true], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES); exit; }
            }
            $summary = build_check_summary_review($uuid);
            if (!is_array($summary)) json_error('まとめを作れませんでした（先に「文字起こし」を実行してください。音声が無い校正ではまとめは作れません）', 422);
            $summary['generated'] = gmdate('c');
            $summary['by'] = $me['name'] ?? ($me['user'] ?? '');
            meta_put($cacheFile, json_encode($summary, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
            echo json_encode(['status' => 'success', 'summary' => $summary, 'cached' => false], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        // ---- 1b) タイトル抽出（{action:'title', uuid, text}）----
        if (($input['action'] ?? '') === 'title') {
            $uuid = $input['uuid'] ?? '';
            if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
            if (!can_delete($uuid, $me)) json_error('権限がありません', 403);   // 作成者のみ
            $title = openai_extract_title($input['text'] ?? '');
            if ($title !== '') update_owner_title($uuid, $title);
            echo json_encode(['status' => 'success', 'title' => $title], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }

        if (!isset($input['uuid']) || !isset($input['data'])) {
            json_error('Invalid JSON payload');
        }

        $uuid = $input['uuid'];
        if (!is_valid_uuid($uuid)) json_error('Invalid uuid');

        // ★重要：PDFが存在するuuidのみ保存を許可
        if (!file_exists_for_uuid($targetDir, $uuid)) json_error('Unknown uuid (pdf not found)', 403);

        // ★作成者本人（または所有者未記録の旧データ）のみ保存可。
        //   正規フローでは録音開始時に本人がPDFをアップロードして uuid を作る＝保存先は必ず本人所有。
        //   この関所が無いと、ログイン済みの研究室メンバーが他人の uuid の注釈を上書きできてしまう。
        if (!can_delete($uuid, $me)) json_error('この原稿を保存する権限がありません（作成者のみ）', 403);

        // data は「文字列(JSONテキスト)」を想定
        $data = $input['data'];
        if (!is_string($data)) json_error('data must be string');

        if (strlen($data) > MAX_JSON_BYTES) json_error('data too large');

        $jsonFile = safe_path($targetDir, $uuid, 'json');

        // 既存上書き可ならLOCKで安全に
        $ok = file_put_contents($jsonFile, $data, LOCK_EX);
        if ($ok === false) json_error('Failed to save data', 500);

        echo json_encode(['status' => 'success']);
        exit;
    }

    // ---- 2a) 録音チャンクの逐次受け取り（AudioWorklet録音）----
    //   生PCM(s16le / INGEST_RATE / mono) を <uuid>.pcm に順次追記し、終了時に ffmpeg で m4a へ組み立てる。
    //   MediaRecorder の「終了時に巨大blobをまとめて送る/一時停止でハング」を避け、落ちても送信済みは残す。
    $ingest = $_POST['action'] ?? '';
    if ($ingest === 'ingest_init' || $ingest === 'ingest_chunk' || $ingest === 'ingest_finish') {
        $me = require_login();
        $uuid = $_POST['uuid'] ?? '';
        if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
        // 音声アップロード/注釈保存と同じ関所：PDFが存在し、かつ作成者本人のみ（他人uuidへの書き込み防止）。
        if (!file_exists_for_uuid($targetDir, $uuid)) json_error('Unknown uuid (pdf not found)', 403);
        if (!can_delete($uuid, $me)) json_error('この原稿に録音を保存する権限がありません（作成者のみ）', 403);

        $pcmPath = safe_path($targetDir, $uuid, 'pcm');   // 組み立て前の生PCM（一時）

        if ($ingest === 'ingest_init') {
            @unlink($pcmPath);                             // 前回の残骸があれば消して0から
            if (@file_put_contents($pcmPath, '', LOCK_EX) === false) json_error('Failed to init staging', 500);
            echo json_encode(['status' => 'success', 'have' => 0]);
            exit;
        }

        if ($ingest === 'ingest_chunk') {
            if (!is_file($pcmPath)) json_error('録音が初期化されていません', 409);
            if (!isset($_FILES['chunk']) || $_FILES['chunk']['error'] !== UPLOAD_ERR_OK) json_error('chunk missing');
            clearstatcache(true, $pcmPath);
            $have = (int)filesize($pcmPath);
            $off  = (int)($_POST['off'] ?? -1);
            $len  = (int)$_FILES['chunk']['size'];
            if ($have + $len > MAX_PCM_BYTES) json_error('Recording too large', 413);
            // 冪等：すでに受領済み範囲の再送（成功を取りこぼした再送）なら have を返して成功扱い
            if ($off >= 0 && $off + $len <= $have) { echo json_encode(['status' => 'success', 'have' => $have]); exit; }
            if ($off !== $have) json_error('offset mismatch (have=' . $have . ')', 409);
            $bytes = file_get_contents($_FILES['chunk']['tmp_name']);
            if ($bytes === false) json_error('Failed to read chunk', 500);
            if (@file_put_contents($pcmPath, $bytes, FILE_APPEND | LOCK_EX) === false) json_error('Failed to append chunk', 500);
            clearstatcache(true, $pcmPath);
            echo json_encode(['status' => 'success', 'have' => (int)filesize($pcmPath)]);
            exit;
        }

        if ($ingest === 'ingest_finish') {
            clearstatcache(true, $pcmPath);
            if (!is_file($pcmPath) || filesize($pcmPath) === 0) json_error('録音データがありません', 409);
            $targetAudio = safe_path($targetDir, $uuid, 'm4a');
            $cmd = '/usr/bin/ffmpeg -nostdin -y -f s16le -ar ' . INGEST_RATE . ' -ac 1 -i ' . escapeshellarg($pcmPath)
                 . ' -c:a aac -b:a 64k -movflags +faststart ' . escapeshellarg($targetAudio) . ' 2>&1';
            $out = @shell_exec($cmd);
            clearstatcache(true, $targetAudio);
            if (!is_file($targetAudio) || filesize($targetAudio) === 0) {
                json_error('音声の組み立てに失敗しました: ' . mb_substr((string)$out, 0, 300), 500);
            }
            @unlink($pcmPath);                             // 生PCMは破棄
            // 尺キャッシュは作り直し（audio_duration_sec が再実測する）
            $o = read_owner($uuid);
            if (is_array($o) && isset($o['audio_dur'])) {
                unset($o['audio_dur']);
                @meta_put(owner_path($uuid), json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            }
            echo json_encode(['status' => 'success', 'audio' => 'files/' . $uuid . '.m4a']);
            exit;
        }
    }

    // ---- 2) 音声アップロード（multipart: uuid + audio）----
    if (isset($_POST['uuid']) && isset($_FILES['audio']) && $_FILES['audio']['error'] === UPLOAD_ERR_OK) {
        $me = require_login();
        $uuid = $_POST['uuid'];
        if (!is_valid_uuid($uuid)) json_error('Invalid uuid');

        // ★重要：PDFが存在するuuidのみアップロードを許可
        if (!file_exists_for_uuid($targetDir, $uuid)) json_error('Unknown uuid (pdf not found)', 403);

        // ★作成者本人（または旧データ）のみ音声を保存可（注釈保存と同じ理由＝他人uuidへの上書き防止）。
        if (!can_delete($uuid, $me)) json_error('この原稿に音声を保存する権限がありません（作成者のみ）', 403);

        if ($_FILES['audio']['size'] > MAX_AUDIO_BYTES) json_error('Audio too large');

        $tmp = $_FILES['audio']['tmp_name'];
        $mime = finfo_mime($tmp);

        // 許可mime（ざっくり）
        $allowed = [
            'audio/mp4',  // m4a
            'video/mp4',  // iOSでvideo/mp4になる場合
            'audio/webm',
            'audio/ogg',
            'application/octet-stream', // 端末によってはこれになるので許可しつつ拡張子で判定
        ];
        if (!in_array($mime, $allowed, true)) {
            json_error('Unsupported audio type: ' . $mime, 415);
        }

        // 拡張子は固定（フロントは m4a 想定なのでここは m4a に寄せる）
        // もし webm/ogg を使うなら、POSTで ext を送らせて whitelist で分岐
        $targetAudio = safe_path($targetDir, $uuid, 'm4a');

        if (!move_uploaded_file($tmp, $targetAudio)) json_error('Failed to upload audio', 500);

        echo json_encode(['status' => 'success', 'audio' => 'files/' . $uuid . '.m4a', 'mime' => $mime]);
        exit;
    }

    // ---- 3) PDFアップロード（multipart: file）----
    if (isset($_FILES['file']) && $_FILES['file']['error'] === UPLOAD_ERR_OK) {
        $me = require_login();

        if ($_FILES['file']['size'] > MAX_PDF_BYTES) json_error('PDF too large');

        $tmp = $_FILES['file']['tmp_name'];

        // 実体チェック（最重要）
        if (!sniff_pdf($tmp)) json_error('Not a PDF', 415);

        $uuid = generateUUIDv4();
        $targetFile = safe_path($targetDir, $uuid, 'pdf');

        if (!move_uploaded_file($tmp, $targetFile)) json_error('Failed to upload file', 500);

        // タイトル＝アップロードされた元ファイル名（履歴表示用）
        $title = '';
        if (isset($_FILES['file']['name'])) {
            $title = preg_replace('/[\x00-\x1f]/', '', (string)$_FILES['file']['name']);
            $title = mb_substr(basename($title), 0, 200);
        }

        // 作成時に所有者を記録（本人だけが削除できるように）
        write_owner($uuid, $me, $title);

        echo json_encode(['uuid' => $uuid]);
        exit;
    }

    json_error('Invalid request or file upload error', 400);
}

// ---- GET: 自分の履歴一覧（ログイン必須）----
if ($method === 'GET' && ($_GET['action'] ?? '') === 'mine') {
    $me = require_login();
    echo json_encode([
        'status'       => 'success',
        'items'        => list_my_reviews($targetDir, $me),      // 自分が作った
        'shared'       => list_shared_reviews($targetDir, $me),  // 自分に共有された
        'requests_in'  => list_requests_in($targetDir, $me),     // 自分に来た依頼(未対応)
        'requests_out' => list_requests_out($targetDir, $me),    // 自分が出した依頼
        'inreview'     => list_inreview($me, $targetDir),        // LabPay依頼の作業中(Phase2)
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: AI下読み（LabResearch）の一覧＋結果 ----
//   ?action=research_precheck&uuid=依頼の原稿
//   依頼者(所有者)とレビュアだけが見られる。保留中は research の bridge に問い合わせて状態・結果を取り込む。
if ($method === 'GET' && ($_GET['action'] ?? '') === 'research_precheck') {
    $me = require_login();
    $uuid = (string)($_GET['uuid'] ?? '');
    if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
    $o = read_owner($uuid);
    if (!is_array($o)) json_error('見つかりません', 404);
    $meUser  = $me['user'] ?? '';
    $meEmail = strtolower(trim((string)($me['email'] ?? '')));
    $isOwner    = ($meEmail !== '' && strtolower(trim((string)($o['email'] ?? ''))) === $meEmail);
    $isReviewer = ($meUser !== '' && isset($o['review_request']['reviewers'][$meUser]));
    if (!$isOwner && !$isReviewer) json_error('権限がありません', 403);

    $list = read_precheck($uuid);
    $changed = false;
    foreach ($list as &$r) {
        if (in_array(($r['status'] ?? ''), ['done', 'error'], true) && array_key_exists('result', $r)) continue;   // 確定済みは問い合わせない
        $rid = (int)($r['research_id'] ?? 0);
        if ($rid <= 0) continue;
        list($code, $j) = research_bridge_call('result', null, ['tool' => ($r['tool'] ?? 'resume'), 'id' => $rid]);
        if ($code === 200 && is_array($j)) {
            $r['status'] = (string)($j['status'] ?? ($r['status'] ?? 'pending'));
            if ($r['status'] === 'done') {
                $r['result'] = $j['result'] ?? null;
                if (($r['tool'] ?? '') === 'paper') {
                    $r['sections'] = $j['sections'] ?? [];
                    if (!empty($j['share_token'])) $r['share_token'] = (string)$j['share_token'];
                }
                $r['finished_at'] = (string)($j['finished_at'] ?? ($j['created_at'] ?? gmdate('c')));
            } elseif ($r['status'] === 'error') {
                $r['error_msg'] = (string)($j['error_msg'] ?? 'エラーが起きました');
            }
            $changed = true;
        }
    }
    unset($r);
    if ($changed) meta_put(precheck_path($uuid), json_encode($list, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));

    // 査読は LabResearch の結果ページでも開ける（ログインすれば本人も可）
    foreach ($list as &$r) {
        if (($r['tool'] ?? '') === 'paper' && !empty($r['share_token'])) {
            $r['view_url'] = 'https://research.nkmr.io/#/paper-review/r/' . $r['share_token'];
        }
    }
    unset($r);

    echo json_encode(['status' => 'success', 'uuid' => $uuid, 'items' => array_values($list)], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: ある「人（依頼者）」への自分のチェック履歴（MTG記録風）----
//   ?action=person_history &(email=... | req=依頼uuid | result=結果uuid)
//   依頼者ごとに、自分が被依頼者として行ったチェックを新しい順でまとめる。
//   他レビュアーのチェック内容（まとめ）は出さず、名前と状態だけ＝個人情報の露出を抑える。
//   対象は「自分が被依頼者の原稿」だけなので、関係のない人は見えない。
if ($method === 'GET' && ($_GET['action'] ?? '') === 'person_history') {
    $me = require_login();
    $meUser = $me['user'] ?? '';
    $email = strtolower(trim($_GET['email'] ?? ''));
    $name = '';

    // req / result から依頼者 email を解決
    if ($email === '' && is_valid_uuid($_GET['req'] ?? '')) {
        $o = read_owner($_GET['req']);
        if (is_array($o)) { $email = strtolower(trim($o['email'] ?? '')); $name = $o['name'] ?? ''; }
    }
    if ($email === '' && is_valid_uuid($_GET['result'] ?? '')) {
        $res = $_GET['result'];
        foreach (iter_owner_metas() as [$u, $o]) {
            if (!isset($o['review_request'])) continue;
            foreach (($o['review_request']['reviewers'] ?? []) as $r) {
                if (($r['result_uuid'] ?? '') === $res) { $email = strtolower(trim($o['email'] ?? '')); $name = $o['name'] ?? ''; break 2; }
            }
        }
    }
    if ($email === '') json_error('人を特定できませんでした', 404);

    $items = [];
    foreach (iter_owner_metas() as [$u, $o]) {
        if (!isset($o['review_request'])) continue;
        if (strtolower(trim($o['email'] ?? '')) !== $email) continue;
        if (!is_file($targetDir . $u . '.pdf')) continue;
        $rr = $o['review_request'];
        $mine = $rr['reviewers'][$meUser] ?? null;
        if (!is_array($mine)) continue;   // 自分が被依頼者の原稿だけ＝自分の履歴
        if ($name === '') $name = $o['name'] ?? '';
        $resUuid = $mine['result_uuid'] ?? null;
        $others = [];
        foreach (($rr['reviewers'] ?? []) as $user => $r) {
            if ($user === $meUser) continue;
            $others[] = ['name' => $r['name'] ?? $user, 'status' => $r['status'] ?? 'pending'];
        }
        $items[] = [
            'reqUuid'    => $u,
            'title'      => $o['title'] ?? '',
            'message'    => $rr['message'] ?? '',
            'created'    => $rr['created'] ?? ($o['created'] ?? ''),
            'myStatus'   => $mine['status'] ?? 'pending',
            'resultUuid' => (is_string($resUuid) && is_valid_uuid($resUuid)) ? $resUuid : null,
            'at'         => $mine['at'] ?? null,
            'summary'    => (is_string($resUuid)) ? read_summary_points($resUuid) : null,   // {points,overall,generated} or null
            'others'     => $others,
        ];
    }
    usort($items, fn($a, $b) => strcmp((string)$b['created'], (string)$a['created']));   // 新しい順
    echo json_encode([
        'status' => 'success',
        'person' => ['email' => $email, 'name' => $name],
        'items'  => $items,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: チェック依頼の原稿を取得（レビュアーがチェックするため）----
if ($method === 'GET' && ($_GET['action'] ?? '') === 'request_get') {
    $me = require_login();
    $uuid = $_GET['uuid'] ?? '';
    if (!is_valid_uuid($uuid)) json_error('Invalid uuid', 400);
    $o = read_owner($uuid);
    if (!is_array($o) || !isset($o['review_request'])) json_error('依頼が見つかりません', 404);
    $amRequester = is_owner($o, $me);
    $rv = $o['review_request']['reviewers'][$me['user'] ?? ''] ?? null;
    $amReviewer = is_requested_reviewer($o, $me);
    // 研究室ログイン済みなら誰でも原稿を閲覧できる（require_loginは通過済み）。
    // チェック(録音して保存)できるのは被依頼者のみ＝canCheck。
    if (!is_file($targetDir . $uuid . '.pdf')) json_error('原稿が見つかりません', 404);
    echo json_encode([
        'status'      => 'success',
        'uuid'        => $uuid,
        'title'       => $o['title'] ?? '',
        'message'     => $o['review_request']['message'] ?? '',
        'requester'   => $o['name'] ?? '',
        'pdf'         => 'files/' . $uuid . '.pdf',
        'amRequester' => $amRequester,
        'amReviewer'  => $amReviewer,
        'canCheck'    => $amReviewer,   // 被依頼者だけがチェック可。他は閲覧のみ
        'myStatus'    => $amReviewer ? ($rv['status'] ?? 'pending') : null,
        'myResult'    => $amReviewer ? ($rv['result_uuid'] ?? null) : null,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: 自分が過去に出した依頼メッセージ（?action=my_request_messages）----
//   再依頼（改訂版を別uuidで上げ直す）時に、前回どんな文面で頼んだかを見返せるようにする。
//   文面のある依頼だけ・新しい順。依頼画面の折りたたみに出す。
if ($method === 'GET' && ($_GET['action'] ?? '') === 'my_request_messages') {
    $me = require_login();
    $items = [];
    foreach (list_requests_out($targetDir, $me) as $r) {
        $msg = trim((string)($r['message'] ?? ''));
        if ($msg === '') continue;
        $items[] = [
            'title'   => trim((string)($r['title'] ?? '')),
            'message' => $msg,
            'created' => $r['created'] ?? '',
        ];
    }
    echo json_encode(['status' => 'success', 'items' => $items], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: 共有カード（?action=share_card&uuid=）----
//   URLだけだと中身が分からないので、共有時にタイトル・著者・チェック者・録音の要約を添える。
//   著者/要約はコストがあるので初回だけ生成して所有者metaにキャッシュ（以後は再課金なし）。
if ($method === 'GET' && ($_GET['action'] ?? '') === 'share_card') {
    $uuid = $_GET['uuid'] ?? '';
    if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
    $o = read_owner($uuid);
    // 閲覧権限と同じ関所（限定公開は作成者＋指定相手のみ・それ以外は公開）。$me は未ログインなら null。
    $me = nkmrauth_identity();
    if (is_array($o) && !can_view_review($o, $me)) json_error('この校正を共有する権限がありません', 403);

    $title    = is_array($o) ? trim((string)($o['title'] ?? '')) : '';
    $reviewer = is_array($o) ? trim((string)($o['name'] ?? '')) : '';

    // 著者：キャッシュ優先。未取得ならPDF1ページ目から抽出してキャッシュ（取れなければ空のままにしない印として'-'は使わず空）。
    $author = is_array($o) ? trim((string)($o['author'] ?? '')) : '';
    if ($author === '' && !($o['author_tried'] ?? false)) {
        $pdf = safe_path($targetDir, $uuid, 'pdf');
        $author = openai_extract_author(pdf_first_page_text($pdf));
        // 抽出を試みた事実も記録（毎回の共有で無駄に再課金しないため）
        $o = owner_merge($uuid, ['author' => $author, 'author_tried' => true]);
    }

    // 録音の要約：キャッシュ優先。未生成で文字起こしがあれば作ってキャッシュ。無ければ空。
    $summary = is_array($o) ? trim((string)($o['share_summary'] ?? '')) : '';
    if ($summary === '' && !($o['share_summary_tried'] ?? false)) {
        $summary = build_share_summary($uuid);
        if ($summary !== '') {
            $o = owner_merge($uuid, ['share_summary' => $summary, 'share_summary_tried' => true]);
        }
        // 文字起こしがまだ無い場合は tried を立てない（後で出来たら作れるように）
    }

    echo json_encode([
        'status'   => 'success',
        'title'    => $title,
        'author'   => $author,
        'reviewer' => $reviewer,
        'summary'  => $summary,
        'url'      => 'https://' . ($_SERVER['HTTP_HOST'] ?? 'pr.nkmr.io') . '/' . $uuid,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: チェックのまとめのキャッシュを取得（?action=check_summary&uuid=）----
if ($method === 'GET' && ($_GET['action'] ?? '') === 'check_summary') {
    require_login();
    $uuid = $_GET['uuid'] ?? '';
    if (!is_valid_uuid($uuid)) json_error('Invalid uuid');
    $cacheFile = meta_dir() . $uuid . '.summary.json';
    if (is_file($cacheFile)) {
        $cached = json_decode(@file_get_contents($cacheFile), true);
        if (is_array($cached)) { echo json_encode(['status' => 'success', 'has' => true, 'summary' => $cached], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES); exit; }
    }
    echo json_encode(['status' => 'success', 'has' => false], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: 作業中タスク1件を取得（Phase2・校閲を開くため・本人のみ）----
if ($method === 'GET' && ($_GET['action'] ?? '') === 'inreview_get') {
    $me = require_login();
    $t = get_inreview($_GET['key'] ?? '', $me);
    if (!$t) json_error('作業中タスクが見つかりません', 404);
    echo json_encode([
        'status'          => 'success',
        'key'             => $t['review_id'] . '_' . $t['reviewer_row_id'],
        'title'           => $t['title'] ?? '',
        'requester'       => $t['requester_name'] ?? '',
        'pull_url'        => $t['pull_url'] ?? '',
        'result_callback' => $t['result_callback'] ?? '',
        'cbt'             => $t['cbt'] ?? '',
        'source_pdf_uuid' => $t['source_pdf_uuid'] ?? '',   // pr側コピー(期限切れpull_urlの代わりに使う)
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---- GET: 研究室メンバー一覧（共有相手ピッカー用）。CORS回避で auth へサーバ中継 ----
if ($method === 'GET' && ($_GET['action'] ?? '') === 'roster') {
    require_login();
    $tok = $_COOKIE['NKMRID'] ?? '';
    $ch = curl_init('https://auth.nkmr.io/?action=roster');
    curl_setopt_array($ch, [
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $tok],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 6,
    ]);
    $r = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if ($r === false || $code < 200 || $code >= 300) json_error('メンバー一覧を取得できませんでした', 502);
    echo $r;   // auth の JSON をそのまま返す
    exit;
}

// ---- GET: uuid で取得 ----
if ($method === 'GET' && isset($_GET['uuid'])) {
    $uuid = $_GET['uuid'];
    if (!is_valid_uuid($uuid)) json_error('Invalid uuid', 400);

    $pdfFile   = safe_path($targetDir, $uuid, 'pdf');
    $jsonFile  = safe_path($targetDir, $uuid, 'json');
    $audioFile = safe_path($targetDir, $uuid, 'm4a');

    if (file_exists($pdfFile) && file_exists($jsonFile)) {
        // ---- アクセス制御（pr_access.php に集約）----
        // 限定公開(restricted かつ recipients あり)なら作成者＋指定相手のみ。それ以外は公開。
        $me = nkmrauth_identity();
        $owner = read_owner($uuid);
        $isOwner = is_owner($owner, $me);
        if (!can_view_review($owner, $me)) {
            json_error($me ? 'この校正の閲覧権限がありません（作成者が指定した人のみ閲覧できます）' : 'この校正は限定公開です。中村研アカウントでログインしてください。', 403);
        }
        list($recipients, $restricted) = review_share_settings($owner);

        $jsonData = file_get_contents($jsonFile);
        if ($jsonData === false) json_error('Failed to read session', 500);

        $resp = [
            'pdf' => 'files/' . $uuid . '.pdf',
            'annotations' => $jsonData
        ];
        if (file_exists($audioFile)) $resp['audio'] = 'files/' . $uuid . '.m4a';
        // ノイズ除去＋音量調整した「クリーン音声」が生成済みなら併せて返す（任意・無ければ元音のみ）
        if (file_exists($targetDir . $uuid . '.clean.m4a')) $resp['audioClean'] = 'files/' . $uuid . '.clean.m4a';

        // ログイン中で、自分の校正（または所有者未記録の旧データ）なら削除可
        $resp['canDelete'] = can_delete($uuid, $me);
        $resp['isOwner'] = (bool)$isOwner;
        if ($isOwner) {                                    // 相手指定・公開設定は作成者にだけ返す
            $resp['recipients'] = $recipients;
            $resp['restricted'] = $restricted;
        }

        echo json_encode($resp, JSON_UNESCAPED_SLASHES);
        exit;
    }

    // 校正JSONはまだ無いが PDF＋依頼(review_request)がある＝未チェックの依頼原稿。
    // 研究室ログイン済みなら「原稿」として返す（クライアントは閲覧ビューへ委譲）。
    if (file_exists($pdfFile)) {
        $owner = read_owner($uuid);
        if (is_array($owner) && isset($owner['review_request'])) {
            $me = nkmrauth_identity();
            if (!$me) json_error('この原稿は中村研アカウントでログインすると閲覧できます。', 403);
            echo json_encode(['status' => 'success', 'manuscript' => true, 'uuid' => $uuid], JSON_UNESCAPED_SLASHES);
            exit;
        }
    }
    json_error('File not found', 404);
}

json_error('Invalid request', 400);
