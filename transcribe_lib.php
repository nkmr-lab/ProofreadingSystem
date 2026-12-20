<?php
// transcribe_lib.php — 文字起こしの「表示用整形」ロジック（副作用なし＝CLIテスト可）。
// transcribe.php（API呼び出し）/ summary_util.php（まとめ）から共用する。
//
// ここに集約する理由：生の whisper 応答・gpt 本文はキャッシュに温存し、整形は毎回ここで
// 適用する設計（＝閾値やロジックを直しても再課金なしで既存の録音すべてに効く）。
// 整形の中身は純粋関数なので、tools/tr_test.php から実データで検証できる。
//
// ★ハルシネーション対策の要点：
//   - whisper は静かな区間で「また会いましょう」「ご視聴ありがとう」等を“自信を持って”捏造する
//     （no_speech_prob は高いが avg_logprob は高い）。per-segment の品質ゲートだけでは落ちない。
//   - これらは「同一文が全体で何度も出る（横断反復）」で検出できる → clean_whisper_segments で除去。
//   - gpt-4o-transcribe も静音で同一文ループに陥る → collapse_repeats を“全体での出現回数上限”で強化。
//   - ハイブリッドは除去後の実発話セグメントだけを時刻アンカーに使い、各セグメント内は
//     start→end で時刻を按分（＝同一時刻に文が団子になって吹き出しが飛ぶのを防ぐ）。

// ハルシネーション抑制のしきい値（Whisper既定に準拠。ボソボソ音声で本物を消しすぎない設定）
if (!defined('NO_SPEECH_MAX')) {
    define('NO_SPEECH_MAX', 0.6);    // これ以上の無発話確率＋低信頼なら無音幻聴として捨てる
    define('LOGPROB_NOSPCH', -1.0);  // 無音判定の信頼度条件
    define('LOGPROB_MIN',    -1.2);  // これ未満は低信頼として単独で捨てる
    define('COMPRESS_MAX',    2.4);  // これ以上は同語反復（反復ハルシネーション）として捨てる
    define('XREPEAT_MIN',       3);  // 同一文が全体でこの回数以上＝無音ループ幻聴の疑い
    define('XREPEAT_NOSPCH',  0.5);  // 横断反復を幻聴と断じる無発話確率の下限（実発話は低い）
    define('HYBRID_PAUSE',    2.5);  // 文字毎時刻は粗いので、この秒数以上の飛びでだけ文を切る
    define('GPT_REPEAT_CAP',    2);  // 実質的な長さの同一文は全体でこの回数まで（超過は反復幻聴）
}

// 配信の決まり文句など、校閲の録音には出ない定型ハルシネーション（正規化後に照合）。
function tr_halluc_phrases() {
    return [
        'ご視聴ありがとうございました', 'ご視聴ありがとうございます',
        'ご覧いただきありがとうございました', '最後までご視聴ありがとうございました',
        'また会いましょう', 'また次回お会いしましょう',
        'チャンネル登録高評価よろしくお願いします', 'おやすみなさい',
    ];
}

function norm_text($t) {
    // 比較用に空白と句読点を除去（Whisper日本語は同一文でも間隔が揺れる）
    return preg_replace('/[\s、。・,.!?！？]+/u', '', (string)$t);
}

// 正規化済みテキストが定型ハルシネーションか（完全一致、または「ご視聴」「チャンネル登録」を含む）。
function seg_is_halluc_phrase($n) {
    if ($n === '') return false;
    foreach (tr_halluc_phrases() as $p) {
        if ($n === norm_text($p)) return true;
    }
    // 校閲では絶対に出ない強い指標は部分一致で落とす
    if (mb_strpos($n, 'ご視聴') !== false) return true;
    if (mb_strpos($n, 'チャンネル登録') !== false) return true;
    return false;
}

// whisper 生セグメント → ハルシネーションを除いた実発話セグメント配列（表示・時刻アンカー共用）。
// 返す各要素: ['start','end','text','n'(正規化)]。
function clean_whisper_segments($raw) {
    $segs = $raw['segments'] ?? [];
    if (!is_array($segs)) return [];
    // 全体での正規化テキスト出現回数（横断反復＝無音ループ幻聴の検出用）
    $freq = [];
    foreach ($segs as $s) {
        $n = norm_text($s['text'] ?? '');
        if ($n !== '') $freq[$n] = ($freq[$n] ?? 0) + 1;
    }
    $out = [];
    foreach ($segs as $s) {
        $text = trim((string)($s['text'] ?? ''));
        if ($text === '') continue;
        $n = norm_text($text);
        if ($n === '') continue;

        $nsp = (float)($s['no_speech_prob']    ?? 0);
        $alp = (float)($s['avg_logprob']       ?? 0);
        $cr  = (float)($s['compression_ratio'] ?? 0);

        if (seg_is_halluc_phrase($n)) continue;                        // 定型幻聴
        if ($nsp >= NO_SPEECH_MAX && $alp < LOGPROB_NOSPCH) continue;  // 無音幻聴
        if ($cr  >= COMPRESS_MAX) continue;                            // 反復（高圧縮）
        if ($alp <  LOGPROB_MIN)  continue;                            // 低信頼
        // 横断反復＋無音寄り＝無音ループ幻聴（実発話は no_speech_prob が低いので残る）
        if (($freq[$n] ?? 0) >= XREPEAT_MIN && $nsp >= XREPEAT_NOSPCH) continue;

        $out[] = [
            'start' => round((float)($s['start'] ?? 0), 2),
            'end'   => round((float)($s['end']   ?? 0), 2),
            'text'  => $text,
            'n'     => $n,
        ];
    }
    return $out;
}

// 生セグメント配列 → 表示用（whisper単独経路）。ハルシネーション除去＋連続重複の畳み込み。
function filter_segments($raw) {
    $cleaned = clean_whisper_segments($raw);
    $out = [];
    $recent = [];   // 直近で採用した正規化テキスト（反復検出用）
    foreach ($cleaned as $s) {
        $n = $s['n'];
        if (in_array($n, array_slice($recent, -2), true)) continue;  // 直近2つと同一＝反復
        $out[] = ['start' => $s['start'], 'end' => $s['end'], 'text' => $s['text']];
        $recent[] = $n;
    }
    return $out;
}

// gpt-4o-transcribe は静かな音声で同一文を延々反復するループ幻聴に陥ることがある
// （例: 24分の録音で「また、この文章は…」が91回）。文に割り、(1)直近2文と同一 (2)実質的な
// 長さの文が全体で GPT_REPEAT_CAP 回を超える、のいずれかを反復として畳む。非連続ループにも効く。
function collapse_repeats($text) {
    $text = str_replace(["\r\n", "\n", "\r"], '', (string)$text);   // gptの任意改行を除去
    $sents = preg_split('/(?<=[。！？!?])/u', $text, -1, PREG_SPLIT_NO_EMPTY);
    if (!is_array($sents) || count($sents) <= 2) return trim($text);
    $out = []; $recent = []; $seen = [];
    foreach ($sents as $s) {
        $s = trim($s);
        if ($s === '') continue;
        $n = norm_text($s);
        if ($n === '') continue;
        if (in_array($n, array_slice($recent, -2), true)) continue;     // 連続反復
        $cnt = $seen[$n] ?? 0;
        if (mb_strlen($n) >= 8 && $cnt >= GPT_REPEAT_CAP) continue;      // 非連続ループ（実質文のみ）
        $out[] = $s; $recent[] = $n; $seen[$n] = $cnt + 1;
    }
    return implode('', $out);
}

// Ws（whisperセグメントの文字列）を win（gptの窓）の先頭から整列し、Wsを全消費したときの
// 窓側の最良終端インデックスを返す（match+2/mismatch-1/gap-1、窓の末尾ギャップは無料）。
function local_align_end($Ws, $win) {
    $L = count($Ws); $M = count($win);
    if ($L === 0 || $M === 0) return 0;
    $prev = [];
    for ($j = 0; $j <= $M; $j++) $prev[$j] = -$j;
    for ($i = 1; $i <= $L; $i++) {
        $cur = [0 => -$i];
        $wi = $Ws[$i-1];
        for ($j = 1; $j <= $M; $j++) {
            $s = ($wi === $win[$j-1]) ? 2 : -1;
            $diag = $prev[$j-1] + $s;
            $up   = $prev[$j] - 1;
            $left = $cur[$j-1] - 1;
            $mx = $diag; if ($up > $mx) $mx = $up; if ($left > $mx) $mx = $left;
            $cur[$j] = $mx;
        }
        $prev = $cur;
    }
    $best = $prev[0]; $bj = 0;
    for ($j = 1; $j <= $M; $j++) { if ($prev[$j] >= $best) { $best = $prev[$j]; $bj = $j; } }
    return $bj;
}

// ハイブリッド：gpt-4o-transcribe の高精度本文に、whisper の実発話セグメント時刻を割り当てる。
function build_hybrid($raw, $gptText) {
    $gptText = collapse_repeats($gptText);           // gptの反復ループ幻聴を畳んでから整列
    $segs = clean_whisper_segments($raw);            // ★幻聴アンカーを除いた実発話だけで整列
    $Gall = preg_split('//u', (string)$gptText, -1, PREG_SPLIT_NO_EMPTY);
    $G = count($Gall);
    if ($G === 0) return [];

    // (1) 各 gpt 文字に whisper セグメント由来の時刻を割り当てる（セグメント単位ローカル整列）。
    //     セグメント内は start→end で按分＝同一時刻に文が団子にならない。
    //     $gapAt[k]=true は「この文字の直前に“実際の無音の間”があった」＝文の切れ目候補。
    //     （補間で付いた1文字ごとの細かな刻みでは切らない＝語の途中でのバラバラ分割を防ぐ。）
    $charTime = array_fill(0, $G, 0.0);
    $gapAt = array_fill(0, $G, false);
    $gpos = 0; $ns = count($segs); $lastT = 0.0; $prevEnd = null;
    foreach ($segs as $idx => $sg) {
        if ($gpos >= $G) break;
        $wtext = preg_replace('/\s+/u', '', (string)($sg['text'] ?? ''));
        $Ws = preg_split('//u', $wtext, -1, PREG_SPLIT_NO_EMPTY);
        $L = count($Ws);
        if ($L === 0) continue;
        $isLast = ($idx === $ns - 1);
        $wlen = $isLast ? ($G - $gpos) : min($G - $gpos, $L * 2 + 40);
        $win = array_slice($Gall, $gpos, $wlen);
        $j = local_align_end($Ws, $win);
        $t0 = round((float)($sg['start'] ?? 0), 2);
        $t1 = round((float)($sg['end'] ?? 0), 2);
        if ($t1 < $t0) $t1 = $t0;
        if ($j > 0) {
            if ($prevEnd !== null && ($t0 - $prevEnd) >= HYBRID_PAUSE) $gapAt[$gpos] = true;  // 実際の無音の間
            for ($k = 0; $k < $j; $k++) {
                $frac = ($j > 1) ? ($k / ($j - 1)) : 0.0;   // 0..1 をセグメント内で按分
                $charTime[$gpos + $k] = $t0 + ($t1 - $t0) * $frac;
            }
            $gpos += $j;
            $lastT = $t1;
            $prevEnd = $t1;
        }
    }
    for ($k = $gpos; $k < $G; $k++) $charTime[$k] = $lastT;   // 余り
    // 時刻を単調増加に補正（整列のゆらぎで前後しても戻さない）
    $mx = 0.0;
    for ($k = 0; $k < $G; $k++) { if ($charTime[$k] < $mx) $charTime[$k] = $mx; else $mx = $charTime[$k]; }

    // (2) gpt 本文を区切る。句読点・読点(SOFT)・文字数上限(HARD)に加え、
    //     実際の無音の間($gapAt)でも分ける（gptが句読点を返さない場合の保険）。
    $HARD = 100;   // 句読点も間も無いときの強制分割(文字)
    $SOFT = 40;    // この長さ以上で読点が来たら分ける
    $out = [];
    $buf = ''; $bufStart = null; $prevT = null;
    for ($k = 0; $k < $G; $k++) {
        $ch = $Gall[$k];
        $t  = $charTime[$k];
        if ($buf !== '' && $gapAt[$k]) {
            $out[] = ['start' => $bufStart, 'end' => $prevT, 'text' => trim($buf)];
            $buf = ''; $bufStart = null;
        }
        if ($bufStart === null) $bufStart = $t;
        $buf .= $ch;
        $prevT = $t;
        $isEnd = preg_match('/[。！？!?\n]/u', $ch);
        $soft  = (mb_strlen($buf) >= $SOFT && preg_match('/[、]/u', $ch));
        $hard  = (mb_strlen($buf) >= $HARD);
        if ($isEnd || $soft || $hard) {
            $tt = trim($buf);
            if ($tt !== '') $out[] = ['start' => $bufStart, 'end' => $t, 'text' => $tt];
            $buf = ''; $bufStart = null;
        }
    }
    if (trim($buf) !== '') $out[] = ['start' => $bufStart ?? $lastT, 'end' => $prevT ?? $lastT, 'text' => trim($buf)];
    return $out;
}

// まとめ等で使う「きれいな本文（時刻なし）」を返す。gpt本文があれば優先、無ければ実発話whisper。
function clean_transcript_text($raw, $gptText = '') {
    $gptText = trim((string)$gptText);
    if ($gptText !== '') return collapse_repeats($gptText);
    $parts = [];
    foreach (clean_whisper_segments($raw) as $s) { if ($s['text'] !== '') $parts[] = $s['text']; }
    return trim(implode(' ', $parts));
}
