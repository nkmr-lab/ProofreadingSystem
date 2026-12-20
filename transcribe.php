<?php
// transcribe.php — OpenAI Whisper で音声を文字起こし（研究室ログイン限定）。
//   GET  ?uuid=...            : 既存の文字起こしを返す（無ければ has=false）
//   POST uuid=... [force=1]   : 生成。force が無ければキャッシュ再利用。
//
// ハルシネーション対策：Whisper の verbose_json が返す品質指標
//   - no_speech_prob（無発話確率）… 無音ハルシネーション
//   - avg_logprob（平均対数確率＝信頼度）… 低信頼な幻聴
//   - compression_ratio（圧縮率）… 高いほど同語反復（反復ハルシネーション）
// でセグメントを間引き、さらに連続重複を畳む。
// 生レスポンスは meta/{uuid}.whisper.json にキャッシュ → 閾値を変えても再課金なしで再適用。
// APIキーは公開リポジトリに置かない → サーバのみの config.local.php から読む。
header('Content-Type: application/json');
require_once __DIR__ . '/nkmrauth.php';
require_once __DIR__ . '/config_util.php';   // local_config()（api.phpと共用）
require_once __DIR__ . '/pr_access.php';      // can_view_review()（api.phpと共用）
require_once __DIR__ . '/pr_util.php';        // is_valid_uuid()（api.phpと共用）
require_once __DIR__ . '/summary_util.php';   // pr_autocache_summary()（文字起こし完了時にまとめも自動生成）
require_once __DIR__ . '/transcribe_lib.php'; // 文字起こしの表示用整形（純粋関数・CLIテスト可）

// 研究室ログイン限定
$me = nkmrauth_identity();
if (!$me) {
    http_response_code(401);
    echo json_encode(['status' => 'error', 'message' => 'ログインが必要です'], JSON_UNESCAPED_UNICODE);
    exit;
}

function j_err($m, $c = 400) {
    http_response_code($c);
    echo json_encode(['status' => 'error', 'message' => $m], JSON_UNESCAPED_UNICODE);
    exit;
}
// is_valid_uuid() は pr_util.php に集約（api.php と共用）。

// ハルシネーション抑制のしきい値・norm_text・collapse_repeats・filter_segments は
// transcribe_lib.php に集約（CLIテスト可・summary_util と共用）。

function respond_from_raw($raw, $me) {
    echo json_encode([
        'status'   => 'success',
        'has'      => true,
        'lang'     => $raw['language'] ?? 'ja',
        'segments' => filter_segments($raw),
        'by'       => $me['email'] ?? '',
        'engine'   => 'whisper',
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ===== 案C ハイブリッド：whisperのセグメント時刻 ＋ gpt-4o-transcribe の高精度本文 =====
// local_align_end / build_hybrid は transcribe_lib.php に集約（CLIテスト可）。

function respond_from_hybrid($raw, $gptText, $me) {
    echo json_encode([
        'status'   => 'success',
        'has'      => true,
        'lang'     => $raw['language'] ?? 'ja',
        'segments' => build_hybrid($raw, $gptText),
        'by'       => $me['email'] ?? '',
        'engine'   => 'hybrid',
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// gpt-4o-transcribe の単発呼び出し（本文を返す。失敗時は''）。
function tr_gpt_one($path, $key, $prompt){
    $ch = curl_init('https://api.openai.com/v1/audio/transcriptions');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $key],
        CURLOPT_POSTFIELDS => ['file'=>new CURLFile($path,'audio/mp4',basename($path)),'model'=>'gpt-4o-transcribe','response_format'=>'json','language'=>'ja','prompt'=>$prompt],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 300,
    ]);
    $r = curl_exec($ch); $c = curl_getinfo($ch, CURLINFO_HTTP_CODE); curl_close($ch);
    if ($c >= 200 && $c < 300){ $d = json_decode((string)$r, true); if (is_array($d)) return trim((string)($d['text'] ?? '')); }
    return '';
}
// gpt-4o-transcribe で本文を得る。★生音声を使う（speechnorm正規化は静かな音声でgptを劣化させるため）。
// ★gpt-4o系は約25分(1500秒)が上限なので、超える音声はチャンク分割して結合する。
function tr_gpt_text($audio, $key, $prompt){
    $dur = 0.0;
    $o = @shell_exec('/usr/bin/ffprobe -v error -show_entries format=duration -of csv=p=0 ' . escapeshellarg($audio) . ' 2>/dev/null');
    $dur = (float)trim((string)$o);
    $CHUNK = 1400;
    if ($dur <= 0 || $dur <= $CHUNK) return tr_gpt_one($audio, $key, $prompt);
    $n = (int)ceil($dur / $CHUNK);
    $parts = [];
    for ($i = 0; $i < $n; $i++){
        $ss = $i * $CHUNK;
        $tmp = sys_get_temp_dir() . '/gptc_' . getmypid() . '_' . $i . '.m4a';
        $cmd = '/usr/bin/ffmpeg -y -ss ' . $ss . ' -t ' . $CHUNK . ' -i ' . escapeshellarg($audio)
             . ' -ac 1 -ar 16000 -c:a aac -b:a 64k ' . escapeshellarg($tmp) . ' 2>/dev/null';
        @exec($cmd, $oo, $rc);
        if ($rc === 0 && is_file($tmp)){ $t = tr_gpt_one($tmp, $key, $prompt); if ($t !== '') $parts[] = $t; @unlink($tmp); }
    }
    return implode("\n", $parts);
}

$filesDir = __DIR__ . '/files/';
$metaDir  = __DIR__ . '/meta/';
if (!is_dir($metaDir)) {
    @mkdir($metaDir, 0755, true);
    @file_put_contents($metaDir . '.htaccess', "Require all denied\n");
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$uuid = $_GET['uuid'] ?? ($_POST['uuid'] ?? '');
if (!is_valid_uuid($uuid)) j_err('Invalid uuid');

// recipients 制限を尊重（限定公開なら本人＋指定相手のみ文字起こし可）。判定は pr_access.php に集約。
$owner = is_file($metaDir . $uuid . '.json') ? json_decode(@file_get_contents($metaDir . $uuid . '.json'), true) : null;
if (!can_view_review($owner, $me)) j_err('閲覧権限がありません', 403);

$rawFile = $metaDir . $uuid . '.whisper.json';   // whisper 生応答のキャッシュ（時刻用）
$gptFile = $metaDir . $uuid . '.gpt.json';       // gpt-4o-transcribe 本文のキャッシュ（本文用）
// 生成中マーカー。長尺の文字起こしは時間がかかりゲートウェイが504を返すことがあるが、
// 生成自体は裏で完遂する。閲覧側はこのマーカーを見て「準備中」を表示し、完了までGETでポーリングする。
// （録音は失敗していないのに「文字起こし失敗」と見えて削除される事故を防ぐため。）
$lockFile   = $metaDir . $uuid . '.transcribing';
$lock_fresh = (is_file($lockFile) && (time() - (int)@filemtime($lockFile) < 1800));   // 30分以内なら生成中

// ---- GET: 既存があれば返す（両方あればハイブリッド、whisperのみなら旧方式）----
if ($method === 'GET') {
    if (is_file($rawFile)) {
        $raw = json_decode(file_get_contents($rawFile), true);
        $gpt = is_file($gptFile) ? json_decode(file_get_contents($gptFile), true) : null;
        if (is_array($raw) && is_array($gpt) && trim($gpt['text'] ?? '') !== '') respond_from_hybrid($raw, $gpt['text'], $me);
        if (is_array($raw)) respond_from_raw($raw, $me);   // gpt未生成の旧キャッシュはwhisperで
    }
    // 未完成：生成中マーカーがあれば processing（閲覧側はポーリングで待つ）、無ければ idle。
    echo json_encode(['status' => 'success', 'has' => false, 'state' => ($lock_fresh ? 'processing' : 'idle'), 'segments' => []], JSON_UNESCAPED_UNICODE);
    exit;
}

// ---- POST: 生成（force が無ければキャッシュ再利用）----
if ($method === 'POST') {
    $force = !empty($_POST['force']);
    if (!$force && is_file($rawFile)) {
        $raw = json_decode(file_get_contents($rawFile), true);
        $gpt = is_file($gptFile) ? json_decode(file_get_contents($gptFile), true) : null;
        if (is_array($raw) && is_array($gpt) && trim($gpt['text'] ?? '') !== '') respond_from_hybrid($raw, $gpt['text'], $me);
        if (is_array($raw)) respond_from_raw($raw, $me);
    }

    // 既に別リクエストが生成中なら、二重起動（＝二重課金）を避けて「準備中」を返す。
    if (!$force && $lock_fresh) {
        echo json_encode(['status' => 'success', 'has' => false, 'state' => 'processing', 'segments' => []], JSON_UNESCAPED_UNICODE);
        exit;
    }
    // 生成開始マーカーを置き、クライアントが504等で切断しても最後まで生成しきる。
    @file_put_contents($lockFile, (string)time(), LOCK_EX);
    register_shutdown_function(function () use ($lockFile) { @unlink($lockFile); });
    @ignore_user_abort(true);

    $cfg = local_config();
    $OPENAI_KEY = (string)($cfg['openai_key'] ?? '');
    $WHISPER_PROMPT = (string)($cfg['whisper_prompt'] ?? '');
    if ($OPENAI_KEY === '') j_err('OpenAI APIキーが未設定です（サーバ管理者に config.local.php の設定を依頼してください）', 500);
    // 語彙・句読点をバイアスして精度を上げるプロンプト（config.local.php の whisper_prompt で上書き可）。
    if ($WHISPER_PROMPT === '') {
        $WHISPER_PROMPT = '日本語の研究論文に対する校閲コメントの音声です。ヒューマンコンピュータインタラクション、ユーザインタフェース、ユーザビリティ、被験者、実験、評価、提案手法、関連研究などの専門用語や、カタカナ語・英単語・人名が含まれます。句読点を適切に付けてください。';
    }

    $audio = $filesDir . $uuid . '.m4a';
    if (!is_file($audio)) j_err('音声が見つかりません', 404);
    if (filesize($audio) > 25 * 1024 * 1024) j_err('音声が大きすぎます（Whisperの25MB上限）', 413);

    // ffmpeg 前処理：ボソボソ音声を持ち上げて認識精度を上げる（あれば使う・失敗しても原音で続行）。
    //   highpass=低域ノイズ除去 / speechnorm=発話音量の正規化 / 16kHz mono AAC（Whisperは16k想定）。
    //   長さは変わらないのでタイムスタンプはそのまま。
    $sendPath = $audio;
    $tmpNorm = null;
    $ff = '/usr/bin/ffmpeg';
    if (is_executable($ff)) {
        $tmpNorm = sys_get_temp_dir() . '/tr_' . $uuid . '_' . getmypid() . '.m4a';
        $cmd = escapeshellarg($ff) . ' -y -i ' . escapeshellarg($audio)
             . ' -ac 1 -ar 16000 -af ' . escapeshellarg('highpass=f=80,speechnorm=e=12.5:r=0.0001:l=1')
             . ' -c:a aac -b:a 64k ' . escapeshellarg($tmpNorm) . ' 2>/dev/null';
        @exec($cmd, $_o, $rc);
        if ($rc === 0 && is_file($tmpNorm) && filesize($tmpNorm) > 1000) {
            $sendPath = $tmpNorm;
        } else {
            if ($tmpNorm && is_file($tmpNorm)) @unlink($tmpNorm);
            $tmpNorm = null;
        }
    }

    $ch = curl_init('https://api.openai.com/v1/audio/transcriptions');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $OPENAI_KEY],
        CURLOPT_POSTFIELDS => [
            'file'            => new CURLFile($sendPath, 'audio/mp4', $uuid . '.m4a'),
            'model'           => 'whisper-1',
            'response_format' => 'verbose_json',
            'language'        => 'ja',
            'prompt'          => $WHISPER_PROMPT,   // 語彙・句読点バイアスで精度向上
            // temperature は送らない＝APIの temperature フォールバック（反復検出時に再デコード）に任せる
        ],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 300,
    ]);
    $resp = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $cerr = curl_error($ch);
    curl_close($ch);

    // gpt-4o-transcribe（高精度本文）。★生音声から（speechnorm劣化回避）＋25分超はチャンク分割。失敗してもwhisperで続行。
    $gptText = tr_gpt_text($audio, $OPENAI_KEY, $WHISPER_PROMPT);

    if ($tmpNorm && is_file($tmpNorm)) @unlink($tmpNorm);   // 正規化一時ファイルを掃除

    if ($resp === false) j_err('OpenAI接続に失敗: ' . $cerr, 502);
    if ($code < 200 || $code >= 300) j_err('文字起こしAPIエラー(HTTP ' . $code . '): ' . substr($resp, 0, 300), 502);

    $raw = json_decode($resp, true);
    if (!is_array($raw)) j_err('APIレスポンスの解析に失敗', 502);

    // whisper 生応答をキャッシュ（時刻用）
    $tmp = $rawFile . '.tmp' . getmypid();
    if (@file_put_contents($tmp, json_encode($raw, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), LOCK_EX) !== false) {
        if (!@rename($tmp, $rawFile)) @unlink($tmp);
    }

    // 文字起こしができたので「まとめ」も自動生成してキャッシュ（人ごとの履歴にそのまま出せる）。
    // 失敗しても文字起こしの返却は続ける。ignore_user_abort 済みなので504後でも完遂する。
    try { pr_autocache_summary($uuid, false, 'auto'); } catch (\Throwable $e) {}

    // gpt 本文をキャッシュ（取れた時のみ）。幻聴に強い高精度本文。
    if ($gptText !== '') {
        $gtmp = $gptFile . '.tmp' . getmypid();
        $gpayload = json_encode(['text' => $gptText, 'model' => 'gpt-4o-transcribe', 'generated' => gmdate('c')], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (@file_put_contents($gtmp, $gpayload, LOCK_EX) !== false) {
            if (!@rename($gtmp, $gptFile)) @unlink($gtmp);
        }
        respond_from_hybrid($raw, $gptText, $me);   // 案C：高精度本文＋whisper時刻
    }

    // gpt が失敗したら whisper だけで返す（従来動作のフォールバック）
    respond_from_raw($raw, $me);
}

j_err('Invalid request');
