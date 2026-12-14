'use strict';

/**
 * panel.js — HSコードワークシート作成君
 * オフライン動作・AIなし・Vanilla JS
 */

// OpenAI Chat Completions で使うモデル名（全6か所で共通）。
const OPENAI_MODEL = 'gpt-6-luna';

// -------------------------------------------------------
// 状態管理
// -------------------------------------------------------
var state = {
  flows: null,         // flows.json の内容
  chapterIndex: null,  // chapter_index.json の内容

  // 検索インデックス（遅延ロード）
  searchIndex: null,      // 配列: [{h, d, c, g}, ...]
  searchMap: null,        // Map: normalizeHtsno(h) -> {d, g}
  searchIndexLoading: false,
  searchIndexCallbacks: [],
  // 8桁の統計品目番号（10桁）に枝分かれしている8桁コードの集合（Set<string>）。
  // ensureSearchIndex() で search_index.json を読んだ時に構築する。ここに無い
  // 8桁コードは「公式データが8桁までしか持たない行」（＝10桁化には統計注記の
  // 下2桁が必要）と判定できる（verifyHtsCode() が使う）。
  eightDigitParents: null,

  // HTS統計注記の下2桁テーブル（遅延ロード。現状は第91類の時計・クロックのみ収録。
  // data/hts_stat_suffix.json: {"9101.11.40": [{"suffix":"10","desc":"Movement"}, ...], ...}）
  statSuffixMap: null,
  statSuffixLoading: false,
  statSuffixCallbacks: [],

  // 別名辞書（遅延ロード）
  aliases: null,          // Object: 別名キー(小文字) -> [正規化コード, ...]
  aliasesLoading: false,
  aliasesCallbacks: [],

  // ウィザード
  currentCategory: null,   // { id, label, chapter, start }
  wizardHistory: [],
  currentNodeId: null,

  leafKey: null,     // leaves のキー
  leafData: null,    // leaves[leafKey]

  // AI入力補助（HSコード分析）が返したコードが、公式HTSデータ（search_index.json）
  // で見つからなかった場合に true。true の間は「次へ」を止める（バグ実例:
  // 4202.32.9550 は存在しないコードをAIがそのまま返し検証なしで通っていた）。
  // trueにできるのは showResultFromAi() のみ。leafData を設定する他の全経路
  // （ウィザード/検索/手動入力/章ブラウズ/保存復元/やり直し）で false に戻す。
  aiCodeUnverified: false,

  // 結果フォーム値
  brand: '',
  model: '',
  customTitle: '',
  country: '',
  qty: 1,
  value: '',
  currency: 'USD',

  // 申告価格の計算（販売価格 − 送料）機能。null＝未使用（従来どおり#inputValueへ
  // 手入力）。使い始めるとオブジェクトになる。
  // { rate, rateDate, rateSource:'ECB'|'manual', salePrice,
  //   freightJpy, peakJpy, fuelJpy, shipJpy, shipUsd, declared, applied }
  dv: null,

  // 発送画面・販売履歴からの商品選択（v1.9.0）で、一覧の「商品ページを開く」
  // リンクをクリックした時にその候補のsalePriceを一時的に控えておく場所。
  // 「開いたページをAI分析」実行時に消費してnullへ戻す（保存/復元の対象外）。
  orderPickSalePrice: null,

  // 確認ウィザード
  confirmBlock: 1,
  confirmDone: false,

  // 会社情報
  company: { name: '', nameTitle: '', email: '', phone: '', certifierName: '', address: '', certifierTitle: '' },

  // ブラウズ
  browseChapter: null,     // 現在開いている章 { chapter, title, count }
  browseChapterData: null, // その章のデータ配列（lazy-loaded）

  // CPSC eFiling 機能（v1.1.0）
  cpsc: null,    // cpsc_efiling_hts.json の内容
  cpscWiz: null, // CPSC判定ウィザード状態
  openaiKey: '',

  // TSCA証明書（FedEx）機能（v1.3.0／複数商品対応 v1.4.0）
  tsca: {
    templateLoaded: false,
    pageCount: null,
    products: [],       // 作業中の商品リスト: [{ description }]。同梱発送など複数商品分をここに貯める
    editingIndex: null, // 商品リストの何番目を編集中か（nullなら新規追加モード）
    form: null,  // 確認画面へ進んだ時点のスナップショット（form.products が確定した商品リスト）
    completed: false // PDFダウンロード成功済みフラグ。trueのまま「ホームへ」を押すとフォームを完全クリアする。
                     // フォームに戻って編集を再開した時点でfalseに戻す（編集内容を黙って消さないため）。
  },
};

// -------------------------------------------------------
// ユーティリティ
// -------------------------------------------------------
function showSection(id) {
  var sections = ['sectionHome', 'sectionBrowse', 'sectionSettings', 'sectionWizard',
                  'sectionResult', 'sectionConfirm', 'sectionPrint',
                  'sectionCpscWiz', 'sectionCpscResult', 'sectionTsca',
                  'watch_sectionInput', 'watch_sectionWizard', 'watch_sectionPrint',
                  'sectionFedex', 'sectionGnr', 'sectionFormChoice', 'orderPickSection'];
  sections.forEach(function(sid) {
    var el = document.getElementById(sid);
    if (el) el.style.display = (sid === id) ? '' : 'none';
  });
}

function showMessage(el, type, text) {
  el.className = 'message ' + type;
  el.textContent = text;
  el.style.display = '';
}

function normalizeHtsno(code) {
  return code.replace(/[.\-\s]/g, '');
}

/** AI入力補助の「未検証コード」状態を解除する。leafData を確定的に設定する
 *  経路（ウィザード／検索／章ブラウズ／手動入力／保存復元／やり直し）から呼ぶ。
 *  未検証時に showResultFromAi() が #aiResultBadge 内に追加した警告・候補リスト
 *  （#aiUnverifiedBox）と、結果画面のブロックメッセージ（#resultMessage）も
 *  合わせて消す。 */
function clearAiUnverified() {
  state.aiCodeUnverified = false;
  var box = document.getElementById('aiUnverifiedBox');
  if (box) box.remove();
  var msg = document.getElementById('resultMessage');
  if (msg) msg.style.display = 'none';
}

/** Strip all dots, hyphens, and spaces from a code for display/storage. */
function stripDots(s) {
  return (s == null ? '' : String(s)).replace(/[.\-\s]/g, '');
}

// -------------------------------------------------------
// 申告価格の計算（販売価格 − 送料）— 純粋関数群
// test_declared_value.js が panel.js からソースごと正規表現で抜き出して
// 評価するため、他の関数に依存させず各関数を自己完結にしてある。
// -------------------------------------------------------

/** CPaSSの送料詳細のうち送料に当たる3項目（運送料金/混雑時割増金/燃料割増金、円）を
 *  合計する。各値はNumber()で数値化し、空文字/NaNは0として扱う。
 *  いずれかが負数なら合計はNaNを返す（呼び出し側でエラー扱いにするため）。 */
function sumShippingJpy(freight, peak, fuel) {
  var raw = [freight, peak, fuel];
  var nums = raw.map(function(v) {
    if (v === '' || v === null || v === undefined) return 0;
    var n = Number(v);
    return isNaN(n) ? 0 : n;
  });
  for (var i = 0; i < nums.length; i++) {
    if (nums[i] < 0) return NaN;
  }
  return nums[0] + nums[1] + nums[2];
}

/** 販売価格（USD、送料込み）と送料合計（円）、為替レート（1USD=?円）から、
 *  税関申告価額（商品代金のみ、USD）を逆算する。
 *  戻り値: { ok:true, shipUsd, declared } または
 *          { ok:false, reason:'invalid_rate'|'invalid_price'|'invalid_ship'|'ship_exceeds_price' } */
function computeDeclaredValue(salePriceUsd, shipJpy, rate) {
  function round2(x) {
    return Math.round((x + Number.EPSILON) * 100) / 100;
  }

  var r = Number(rate);
  if (!isFinite(r) || r <= 0) return { ok: false, reason: 'invalid_rate' };

  var price = Number(salePriceUsd);
  if (!isFinite(price) || price < 0) return { ok: false, reason: 'invalid_price' };

  var ship = Number(shipJpy);
  if (!isFinite(ship) || ship <= 0) return { ok: false, reason: 'invalid_ship' };

  var shipUsd = round2(ship / r);
  var declared = round2(price - shipUsd);

  if (declared < 0) return { ok: false, reason: 'ship_exceeds_price' };

  return { ok: true, shipUsd: shipUsd, declared: declared };
}

/** ワークシート印字用の1行（Basis行）を組み立てる。dvが無い、またはdv.appliedが
 *  falseなら空文字を返す（反映済みの時だけ印字する）。 */
function formatDeclaredValueNote(dv) {
  if (!dv || !dv.applied) return '';

  function formatJpy(n) {
    var v = Math.round(Number(n) || 0);
    var neg = v < 0;
    v = Math.abs(v);
    var s = String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + s;
  }

  function formatUsd(n) {
    var v = Number(n);
    if (!isFinite(v)) v = 0;
    return v.toFixed(2);
  }

  var rateText = dv.rateDate
    ? ('@ ' + formatUsd(dv.rate) + ' JPY/USD (ECB ' + dv.rateDate + ')')
    : ('@ ' + formatUsd(dv.rate) + ' JPY/USD (manual rate)');

  return 'Sale price ' + formatUsd(dv.salePrice) + ' USD − shipping ' +
    formatJpy(dv.shipJpy) + ' JPY (freight ' + formatJpy(dv.freightJpy) +
    ' + peak ' + formatJpy(dv.peakJpy) + ' + fuel ' + formatJpy(dv.fuelJpy) + ') ' +
    rateText + ' = ' + formatUsd(dv.shipUsd) + ' USD → declared ' +
    formatUsd(dv.declared) + ' USD';
}

/**
 * dotCode(s) — periodless code → dotted HTSUS/HS form for USITC URL.
 *   10 digits → 4-2-2-2  e.g. "9503000011" → "9503.00.00.11"
 *    8 digits → 4-2-2    e.g. "91011140"   → "9101.11.40"
 *    6 digits → 4-2      e.g. "950300"     → "9503.00"
 *   other     → returned as-is
 */
function dotCode(s) {
  var c = (s == null ? '' : String(s)).replace(/[.\-\s]/g, '');
  if (c.length === 10) {
    return c.slice(0,4) + '.' + c.slice(4,6) + '.' + c.slice(6,8) + '.' + c.slice(8,10);
  }
  if (c.length === 8) {
    return c.slice(0,4) + '.' + c.slice(4,6) + '.' + c.slice(6,8);
  }
  if (c.length === 6) {
    return c.slice(0,4) + '.' + c.slice(4,6);
  }
  return c;
}

// -------------------------------------------------------
// HTSコード検証（2026-09-16追加）
// -------------------------------------------------------
/**
 * verifyHtsCode(clean) — 与えられた桁のみのコード（normalizeHtsno済み）を
 * 公式データ（state.searchMap, search_index.json）と統計注記テーブル
 * （state.statSuffixMap, data/hts_stat_suffix.json）に照らして判定する純粋関数。
 *
 * 背景（実測事実）: 公式USITCデータには「8桁までしか行が無い」項番が多数ある
 * （例: 9102.29.60 は8桁のまま葉で、10桁の子は存在しない）。10桁目までの
 * 内訳（統計品目番号／statistical suffix）はJSONではなく各類の
 * Statistical Notes（PDFのみ）で定義されているため、正しい10桁コード
 * （例: 9102.29.60.10）を「公式データに無い」として8桁へ差し戻すのは誤り。
 * 米国向け通関申告には10桁が必要なので、8桁のまま確定させるのも誤り。
 * この関数はその中間状態（'parent8'）を判定し、呼び出し側が「8桁までは公式
 * データで確認済み・下2桁は統計注記で決まる」ことを表示できるようにする。
 *
 * @param {string} clean 桁のみ（ドット無し）のコード文字列
 * @returns {object} 以下のいずれか:
 *   {status:'exact', code, desc, duty}
 *     — clean がそのまま公式データ（searchMap）に存在する。
 *   {status:'parent8', code(=10桁のclean), desc, duty, parent(=8桁), suffixOk, allowed}
 *     — clean が10桁で、前8桁が公式データに存在し、かつその8桁行に10桁の子が
 *       無い（＝8桁のまま公式の葉）場合。suffixOk: 統計注記テーブルにその8桁行が
 *       あり、下2桁がその一覧に含まれていれば true／一覧にあるが含まれなければ
 *       false／統計注記テーブルにその8桁行が無ければ null（第91類以外など不明）。
 *       allowed: 統計注記テーブルの一覧（無ければ null）。
 *   {status:'short', code, found, desc, duty}
 *     — clean が10桁未満（8桁以下）。found は clean がそのまま公式データに
 *       存在するかどうか（存在すればdesc/dutyを含める）。
 *   {status:'missing'}
 *     — 上記のいずれにも当てはまらない（10桁で前8桁も存在しない、または
 *       前8桁行に10桁の子が既にある＝本来は10桁で探すべきなのに見つからない、
 *       または11桁以上など想定外の桁数）。
 */
function verifyHtsCode(clean) {
  clean = clean || '';
  var map = state.searchMap;

  // 1. 10桁未満（8桁以下）は、公式データに存在するか否かに関わらず常に
  //    「短い」として扱う（米国向け通関申告には10桁が必要なため）。桁数チェックを
  //    完全一致チェックより先に行う点に注意（8桁のまま公式データに載っている
  //    行 — 例: 9101.11.40 — をここで誤って'exact'として即確定させない）。
  if (clean.length < 10) {
    var shortEntry = map ? map.get(clean) : null;
    return {
      status: 'short',
      code: clean,
      found: !!shortEntry,
      desc: shortEntry ? (shortEntry.d || '') : '',
      duty: shortEntry ? (shortEntry.g || '') : ''
    };
  }

  // 2. 10桁ちょうどで、公式データにそのまま存在する（完全一致）。
  if (clean.length === 10 && map && map.has(clean)) {
    var exact = map.get(clean);
    return { status: 'exact', code: clean, desc: exact.d || '', duty: exact.g || '(情報なし)' };
  }

  if (clean.length === 10) {
    var eight = clean.substring(0, 8);
    var eightEntry = map ? map.get(eight) : null;
    var hasChildren = !!(state.eightDigitParents && state.eightDigitParents.has(eight));

    if (eightEntry && !hasChildren) {
      // 8桁までは公式データに存在し、10桁の子は無い＝8桁が公式の葉。
      // 下2桁（統計品目番号）が正しいかを統計注記テーブルで確認する。
      var suffix = clean.substring(8, 10);
      var stat = state.statSuffixMap ? state.statSuffixMap[dotCode(eight)] : null;
      var suffixOk = null;
      var allowed = null;
      if (stat && stat.length) {
        allowed = stat;
        suffixOk = stat.some(function(s) { return s.suffix === suffix; });
      }
      // 2026-09-16追加: 腕時計のWatch Worksheet運用コード（WATCH_WORKSHEET_CODES、
      // 3件）は、公式の統計注記テーブルとは無関係にプロダクトオーナー承認済みの
      // 固定コードのため、統計注記の一致・不一致に関わらず常にOK扱いにする
      // （実測: 9102215040→統計注記は10/20/30のみで下2桁40は本来不一致、
      // 9102119500→統計注記は10/20/30/40のみで下2桁00は本来不一致。どちらも
      // このガードが無いと赤警告が誤って出る）。
      var isWatchTable = WATCH_WORKSHEET_CODES.indexOf(clean) !== -1;
      if (isWatchTable) {
        suffixOk = true;
      }
      return {
        status: 'parent8',
        code: clean,
        desc: eightEntry.d || '',
        duty: eightEntry.g || '(情報なし)',
        parent: eight,
        suffixOk: suffixOk,
        allowed: allowed,
        watchTable: isWatchTable
      };
    }
    // 前8桁が存在しない、または10桁の子が別にある（＝10桁で探すべきなのに
    // 見つからない）場合は「見つからない」として扱う。
    return { status: 'missing' };
  }

  // 11桁以上など想定外
  return { status: 'missing' };
}

// -------------------------------------------------------
// 収集品・コレクター年齢ガード（2026-09-17追加、v1.7.16／同日 製品オーナー方針で拡張）
// -------------------------------------------------------
/**
 * applyCollectorAgeGuard(code, title) — AI経路（callOpenAI）が返したHTSUSコードと
 * タイトルの矛盾を機械的に検出・補正する純粋関数。
 *
 * 背景（実測事実）: 手動ウィザードとタイトルの年齢ルール（フィギュア・収集品は
 * "For Ages 15+"、トレーディングカードは "For Ages 13+"）は、13+/15+のおもちゃは
 * 9503.00.00.90（Other＝子供向け製品ではない）、.0071/.0073（膨張式ボールは
 * .0011/.0013）は子供向け（3歳未満／3〜12歳）という前提で設計されている。
 * しかしAI経路にはこの対応関係を強制するルールが無く、実例として
 * 「9503000073」＋タイトル「... For Ages 15+」という自己矛盾が返ってきた。
 * プロンプト側の指示（callOpenAIのsystemPrompt）だけではAI出力の非決定性を
 * 防げないため、ここで機械的に補正する。
 *
 * 2026-09-17 製品オーナー方針（追加分）: ポケモンセンターのぬいぐるみが
 * 9503000073＋タイトルに年齢表記が一切無いまま確定した実例を受け、標準決定として
 * 「9503類はフィギュア／ぬいぐるみの区別なく既定でFor Ages 15+（コレクター）
 * 扱い、トレーディングカードは13+」に統一。タイトルに"For Ages N+"の記載が
 * 全く無い場合も、13+以上の記載がある場合と同じく.90へ補正する
 * （柔らかい・可愛いという見た目だけで子供向けと誤判定しない）。
 *
 * @param {string} code 判定対象のHTSUSコード（10桁想定。ドット付きでも可）
 * @param {string} title 表示予定のタイトル（"For Ages N+" を含むかを見る）
 * @returns {{code: string, adjusted: boolean, from: string, ageLabel: (string|null), reason: (string|null)}}
 *   code: 補正後のコード（桁のみ）。補正しない場合は正規化した入力をそのまま返す。
 *   adjusted: 補正を行ったかどうか。
 *   from: 補正前の元コード（桁のみ）。
 *   ageLabel: 補正の根拠になったタイトル中の年齢表記（例: "For Ages 15+"）。
 *     年齢表記が無く補正した場合、および補正しなかった場合は null。
 *   reason: 補正理由の種別。'age_label'＝タイトルに13+/15+の明示表記があった、
 *     'no_age'＝タイトルに年齢表記が一切無かった（既定値適用）。補正しなかった
 *     場合は null。
 *
 * 2026-09-17レビュー指摘対応: 正規化後の桁数が厳密に10桁の場合のみ判定する
 * （8桁未満・11桁以上は素通り。AIは本来10桁のみを返す前提だが、想定外の
 * 桁数の文字列に対して部分文字列を誤って「下2桁」と解釈してしまう事故を防ぐ）。
 */
function applyCollectorAgeGuard(code, title) {
  var clean = normalizeHtsno(code || '');
  var result = { code: clean, adjusted: false, from: clean, ageLabel: null, reason: null };

  if (clean.length !== 10) return result;
  if (clean.indexOf('95030000') !== 0) return result;

  var suffix = clean.substring(8, 10);
  var CHILD_SUFFIXES = ['11', '13', '71', '73'];
  if (CHILD_SUFFIXES.indexOf(suffix) === -1) return result;

  var m = String(title || '').match(/For\s+Ages?\s+(\d{1,2})\s*\+/i);
  if (!m) {
    // タイトルに年齢表記が一切無い（例: 新品・ポケモンセンターのぬいぐるみで
    // AIが年齢を書かなかった）場合、このツールでは9503類の既定を
    // "For Ages 15+"（コレクター向け）として扱うため、無条件で.90へ補正する。
    return { code: '9503000090', adjusted: true, from: clean, ageLabel: null, reason: 'no_age' };
  }

  var age = parseInt(m[1], 10);
  if (isNaN(age) || age < 13) return result;

  return { code: '9503000090', adjusted: true, from: clean, ageLabel: 'For Ages ' + age + '+', reason: 'age_label' };
}

/** applyCollectorAgeGuard() の結果からAI判定理由欄（#aiResultBadge）に追記する
 *  注記テキストを組み立てる共通ヘルパー。adjustedがfalse／guardが無い場合は
 *  nullを返す（呼び出し側で「追記しない」判定に使える）。showResultFromAi()の
 *  新規AI呼び出し経路と、差し戻し再選定（callOpenAIReselect結果）経路の
 *  両方で共用する（2026-09-17レビュー指摘: 年齢正規表現の重複排除）。
 *  reason:'no_age'（タイトルに年齢表記が無く既定値を適用したケース）は、
 *  reason:'age_label'（13+/15+の明示表記に合わせたケース）と文言を分ける
 *  （2026-09-17 製品オーナー方針拡張）。 */
function buildAgeGuardNote(guard) {
  if (!guard || !guard.adjusted) return null;
  if (guard.reason === 'no_age') {
    return '（9503類はこのツールでは既定で For Ages 15+（コレクター向け）として扱うため ' +
      dotCode(guard.code) + ' に補正しました。元のAI提示: ' + dotCode(guard.from) +
      '。タイトルに「For Ages 15+」を追記してください。乳幼児向け玩具など明らかに' +
      '子供向けの製品なら、タイトルに対象年齢（例: For Ages 3+）を入れて元のコードを' +
      '手動で適用してください）';
  }
  var label = guard.ageLabel || 'For Ages 13+/15+';
  return '（タイトルの年齢表記「' + label + '」に合わせて ' + dotCode(guard.code) +
    ' に補正しました。元のAI提示: ' + dotCode(guard.from) + '）';
}

/** #resultHtsusLabel（コードボックスの見出し）を verifyHtsCode() の結果に合わせて更新する。 */
function updateHtsusLabel(vr) {
  var labelEl = document.getElementById('resultHtsusLabel');
  if (!labelEl) return;
  if (vr.status === 'short' && vr.code.length === 0) {
    // コード自体が未確定（例: flows.jsonの「要確認」プレースホルダー葉）。
    // 「0桁」という数値表示は誤解を招くため専用の文言にする。
    labelEl.textContent = 'HTSUS（未確定）';
  } else if (vr.status === 'short') {
    labelEl.textContent = 'HTSUS（' + vr.code.length + '桁・下2桁の統計品目番号が必要）';
  } else {
    labelEl.textContent = 'HTSUS（10桁）';
  }
}

/** #htsStatSuffixNote（コードボックス直下の注記欄）を verifyHtsCode() の結果に
 *  合わせて描画する。ブロックはしない（表示のみ）。実際にconfirmへ進めるかどうかは
 *  goToConfirm() の10桁ガードが別途判定する。 */
function renderStatSuffixNote(noteEl, vr) {
  if (!noteEl) return;

  if (vr.status === 'short' && vr.code.length === 0) {
    // コード自体が未確定（例: flows.jsonの「要確認」プレースホルダー葉）。
    // 「0桁までしかありません」は事実と異なる誤解を招く表現なので専用文言にする。
    noteEl.className = 'message error';
    noteEl.textContent = 'このルートではコードが確定していません。キーワード検索・章から探す・手動入力の' +
      'いずれかで10桁のコードを確定してください。';
    noteEl.style.display = '';
    return;
  }

  if (vr.status === 'short') {
    var stat8 = (vr.code.length === 8 && state.statSuffixMap) ? state.statSuffixMap[dotCode(vr.code)] : null;
    var msg;
    if (stat8 && stat8.length) {
      var list = stat8.map(function(s) { return s.suffix + '=' + s.desc; }).join(' / ');
      msg = '公式HTSはこの行を8桁までしか持ちません。下2桁（統計品目番号）を確認し、' +
        '「HTSUSコード（手動修正可）」欄に10桁で入力してください。この行で認められる下2桁: ' + list;
    } else {
      msg = 'このコードは' + vr.code.length + '桁までしかありません。公式HTSの統計注記で下2桁を確認し、' +
        '「HTSUSコード（手動修正可）」欄に10桁で入力してください。';
    }
    noteEl.className = 'message error';
    noteEl.textContent = msg;
    noteEl.style.display = '';
    return;
  }

  if (vr.status === 'parent8') {
    // 2026-09-16追加: 腕時計のWatch Worksheet運用コード（3件）は、下の赤警告・
    // グレー(info)注記のどちらも出さず、専用の青い注記だけを表示する
    // （公式の統計注記との一致・不一致は無関係。verifyHtsCode()側でsuffixOk済み）。
    if (vr.watchTable) {
      noteEl.className = 'message info';
      noteEl.textContent = '⌚ Watch Worksheet と同じ運用コードです。';
      noteEl.style.display = '';
      return;
    }
    var chapterNo = vr.parent.substring(0, 2);
    var suffixDigits = vr.code.substring(8, 10);
    if (vr.suffixOk === false) {
      var allowedList = (vr.allowed || []).map(function(s) { return s.suffix + '=' + s.desc; }).join(' / ');
      noteEl.className = 'message error';
      noteEl.textContent = '下2桁 ' + suffixDigits + ' は公式の統計注記にありません。この行で認められる下2桁: ' +
        allowedList + '（公式表はこの行を8桁までしか持たず、下2桁は第' + chapterNo + '類の統計注記で決まります）';
    } else if (vr.suffixOk === null) {
      noteEl.className = 'message info';
      noteEl.textContent = '下2桁は公式JSONにない値です。公式HTSの統計注記で確認してください。' +
        '（公式表はこの行を8桁までしか持たず、下2桁は第' + chapterNo + '類の統計注記で決まります）';
    } else {
      noteEl.className = 'message info';
      noteEl.textContent = '公式表はこの行を8桁までしか持たず、下2桁「' + suffixDigits +
        '」は第' + chapterNo + '類の統計注記に基づく値です（確認済み）。';
    }
    noteEl.style.display = '';
    return;
  }

  noteEl.style.display = 'none';
  noteEl.textContent = '';
}

/** 結果画面（#sectionResult）が state.leafData.htsus を表示するたびに呼ぶ共通処理。
 *  ラベル（#resultHtsusLabel）と注記欄（#htsStatSuffixNote）を verifyHtsCode() の
 *  結果に合わせて更新する。search_index.json / hts_stat_suffix.json が未ロードの
 *  場合は読み込んでから再描画する（結果画面自体はデータ待ちで固まらせない）。
 *  showResult()（ウィザード葉・検索・章ブラウズ・AI確定・復元の全経路が通る）、
 *  および showResult() を経由しない直接DOM操作の2箇所（applyManualCode,
 *  selectAiCandidateCode）から呼ぶ。 */
function updateHtsStatSuffixDisplay() {
  var noteEl = document.getElementById('htsStatSuffixNote');
  if (!noteEl) return;
  var clean = normalizeHtsno(state.leafData ? (state.leafData.htsus || '') : '');

  function render() {
    var vr = verifyHtsCode(clean);
    updateHtsusLabel(vr);
    renderStatSuffixNote(noteEl, vr);
  }

  if (state.searchMap && state.statSuffixMap) {
    render();
  } else {
    noteEl.style.display = 'none';
    ensureSearchIndex(function() { ensureStatSuffix(function() { render(); }); });
  }
}

// -------------------------------------------------------
// 腕時計 Watch Worksheet 判定表（2026-09-16追加、v1.7.15）
// -------------------------------------------------------
/**
 * WATCH_WORKSHEET_HTS — 腕時計のHTSUSは、公式USITCの行単位テーブル（search_index.json）
 * を直接読むのではなく、この固定表（Watch Worksheetの運用ルール。既存のWatch
 * セクション ~getHtsCandidates() が元々持っていたルール5の代表コード3つ）を正とする
 * （プロダクトオーナー決定・2026-09-16）。ムーブメント種別（クオーツ／機械式）×
 * ケースが貴金属のみで出来ているか否か、の2軸で決まる。「AI HS分析」経路
 * （showResultFromAi）と、Watchセクション既存のgetHtsCandidates()の両方がここを
 * 共通の元データとして参照する（単一の真実源）。
 *
 * クオーツ＋貴金属ケースの組み合わせは、Watch Worksheetの既存ルールに元々規定が
 * 無い（getHtsCandidates()は元々この組み合わせで候補なし=[]を返していた）。
 * watchWorksheetCode()もこれをそのまま踏襲し、この組み合わせでは null を返す
 * （2026-09-16レビュー指摘: 表に無い組み合わせを推測で埋めてはならない。既存の
 * Watchセクションと完全に同じ「候補なし」挙動にする）。
 */
var WATCH_WORKSHEET_HTS = [
  { code: '9102.21.5040', movement: 'quartz',     preciousCase: false, desc: '腕時計 / クオーツ / 非貴金属ケース' },
  { code: '9102.21.7010', movement: 'mechanical', preciousCase: false, desc: '腕時計 / 機械式 / 非貴金属ケース' },
  { code: '9102.11.9500', movement: 'mechanical', preciousCase: true,  desc: '腕時計 / 機械式 / 貴金属ケース' }
];

/** WATCH_WORKSHEET_HTS の3コード（桁のみ、ドット無し）。統計注記の警告免除
 *  チェック（verifyHtsCode/renderStatSuffixNote）で使う。 */
var WATCH_WORKSHEET_CODES = WATCH_WORKSHEET_HTS.map(function(e) { return stripDots(e.code); });

/**
 * watchWorksheetCode(movement, preciousCase) — Watch Worksheet表から10桁コード
 * （桁のみ）を返す純粋関数。
 * @param {string} movement 'quartz' | 'mechanical'
 * @param {boolean} preciousCase true=ケースが貴金属のみで構成
 * @returns {string|null} 10桁コード（該当なしは null）
 *
 * クオーツ＋貴金属ケースは表に無い組み合わせのため null を返す（既存の
 * Watchセクション getHtsCandidates() が候補なし=[]を返す組み合わせと同じ。
 * 呼び出し側は null を「推測不能」として扱い、コードを確定させてはならない）。
 */
function watchWorksheetCode(movement, preciousCase) {
  var isPrecious = !!preciousCase;
  var entry = WATCH_WORKSHEET_HTS.filter(function(e) {
    return e.movement === movement && e.preciousCase === isPrecious;
  })[0];
  return entry ? stripDots(entry.code) : null;
}

function escapeHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// -------------------------------------------------------
// 発送画面・販売履歴からの商品選択（v1.9.0）— DOM非依存の純粋関数
// これらはCPaSS発送画面（cpass.ebay.com）・eBay Seller Hub販売履歴の両方の
// レイアウトを想定した「番号／タイトル／価格」抽出の部品。test_order_pick.js で
// 個別にユニットテストする。実際にタブへ注入して使うのは、このロジックを
// 完全に複製した orderPickPageExtractFunc()（下記、chrome.scripting.executeScript
// 用）である。chrome.scripting.executeScriptのfuncはクロージャを持ち越せない
// （実行先で完全に独立した関数として評価される）ため、ここの関数をそのまま
// 対象タブへ渡すことはできない（fedexPageExtractFunc()と同じ制約・同じ理由）。
// 【保守メモ】ここの関数を変更した場合は orderPickPageExtractFunc() 内の
// 同名ロジックも必ず同じ内容に更新すること。
// -------------------------------------------------------

/** href文字列から /itm/ の後ろの商品番号（9〜15桁）を取り出す。
 *  見つからなければnull。 */
function parseItemIdFromHref(href) {
  if (typeof href !== 'string' || !href) return null;
  var m = /\/itm\/(\d{9,15})/.exec(href);
  return m ? m[1] : null;
}

/** テキスト中から商品番号を拾う。対応パターン:
 *  - 括弧付き12桁 "(398366096165)"（CPaSS発送画面の一覧・詳細モーダル）
 *  - ラベル付き "Item ID: 137607673436"（eBay Seller Hub 注文詳細、コロンなし・
 *    全角コロンも許容。2026-09-21仕様追加）
 *  出現順（index昇順）で返す。同じ番号が複数箇所に出現すれば複数件返る
 *  （重複排除は呼び出し側で dedupeCandidates() を使って行う）。 */
function parseItemIdsFromText(text) {
  var found = [];
  if (typeof text !== 'string' || !text) return found;
  var reParen = /\((\d{12})\)/g;
  var reLabel = /Item ID[:：]?\s*(\d{12})/gi;
  var m;
  while ((m = reParen.exec(text)) !== null) {
    found.push({ itemId: m[1], index: m.index });
  }
  while ((m = reLabel.exec(text)) !== null) {
    found.push({ itemId: m[1], index: m.index });
  }
  found.sort(function(a, b) { return a.index - b.index; });
  return found;
}

/** テキストから最初のUSD金額を拾う。「80.00 USD」形式（CPaSS発送画面）に加え、
 *  「$35.89」のような"USD"表記のないドル記号形式（eBay Seller Hub、
 *  2026-09-21仕様追加）にも対応する。カンマ区切り（例: 1,234.50）も許容する。
 *  見つからなければnull。 */
function parseUsdPrice(text) {
  if (typeof text !== 'string' || !text) return null;
  var re = /(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*USD|\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/;
  var m = re.exec(text);
  if (!m) return null;
  var raw = m[1] || m[2];
  var num = parseFloat(String(raw).replace(/,/g, ''));
  return isNaN(num) ? null : num;
}

/** 商品番号（itemId）で重複排除する。番号順ではなく出現順（配列の並び順）を
 *  維持したまま、最初に現れた1件だけを残す。呼び出し側でソース1（href由来）の
 *  候補を先に積んでおけば、この関数がそのままソース1優先の重複排除になる。 */
function dedupeCandidates(candidates) {
  var seen = {};
  var out = [];
  (candidates || []).forEach(function(c) {
    if (!c || !c.itemId) return;
    if (seen[c.itemId]) return;
    seen[c.itemId] = true;
    out.push(c);
  });
  return out;
}

/** 開始要素から祖先を数段（最大depth）辿りながら、直前の兄弟要素または自分自身の
 *  テキスト（商品番号のパターン部分は除去）で最初に見つかった8文字以上の
 *  非空テキストをタイトル候補として返す。見つからなければ空文字。 */
function findNearbyTitle(startEl, maxDepth) {
  var el = startEl;
  var depth = maxDepth || 5;
  for (var i = 0; el && i < depth; i++) {
    var sib = el.previousElementSibling;
    while (sib) {
      var t = (sib.textContent || '').trim();
      if (t.length >= 8) return t.substring(0, 200);
      sib = sib.previousElementSibling;
    }
    var own = (el.textContent || '').trim()
      .replace(/\(\d{12}\)/g, '')
      .replace(/Item ID[:：]?\s*\d{12}/gi, '')
      .trim();
    if (own.length >= 8) return own.substring(0, 200);
    el = el.parentElement;
  }
  return '';
}

/** 開始要素から祖先を数段（最大depth）辿りながら、最初に見つかったUSD金額を返す。
 *  見つからなければnull。 */
function findNearbyUsdPrice(startEl, maxDepth) {
  var el = startEl;
  var depth = maxDepth || 6;
  for (var i = 0; el && i < depth; i++) {
    var price = parseUsdPrice(el.textContent || '');
    if (price !== null) return price;
    el = el.parentElement;
  }
  return null;
}

/** ページDOM（doc、document互換オブジェクト）から注文候補（商品番号・タイトル・
 *  価格）を抽出する。テスト可能な形で定義しているが、実際にタブへ注入して使う
 *  のはこのロジックを完全に複製した orderPickPageExtractFunc()（chrome.scripting.
 *  executeScript用）である（このファイル冒頭の説明コメント参照）。
 *  最大50件まで返す。 */
function extractOrderItemsFromDom(doc) {
  var MAX_CANDIDATES = 50;
  var raw = [];

  // ソース1: a[href*="/itm/"]
  var anchors = doc.querySelectorAll('a[href*="/itm/"]');
  for (var i = 0; i < anchors.length; i++) {
    var a = anchors[i];
    var href = (a.getAttribute && a.getAttribute('href')) || a.href || '';
    var itemId = parseItemIdFromHref(href);
    if (!itemId) continue;
    raw.push({
      itemId: itemId,
      title: (a.textContent || '').trim().substring(0, 200),
      salePrice: findNearbyUsdPrice(a)
    });
  }

  // ソース2: テキスト中の番号パターン（括弧12桁 / "Item ID:" ラベル）
  if (doc.createTreeWalker) {
    var root = doc.body || doc;
    var walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var node;
    while ((node = walker.nextNode())) {
      var ids = parseItemIdsFromText(node.nodeValue || '');
      if (!ids.length) continue;
      var el = node.parentElement || node.parentNode;
      for (var j = 0; j < ids.length; j++) {
        raw.push({
          itemId: ids[j].itemId,
          title: findNearbyTitle(el),
          salePrice: findNearbyUsdPrice(el)
        });
      }
    }
  }

  return dedupeCandidates(raw).slice(0, MAX_CANDIDATES).map(function(c) {
    return {
      itemId: c.itemId,
      title: c.title || '',
      salePrice: (c.salePrice === undefined) ? null : c.salePrice
    };
  });
}

/** AI応答のタイトル/説明文を受け取る全箇所（HS分析のタイトル、TSCA/GNR/FedExの
 *  タイトル・説明文）で共通に通す軽量サニタイズ。2026-08-14対応: プロンプトの書式説明
 *  "[<Brand>]"（ブランド任意の意味）をAIが文字通り解釈し、ブランド不明時に
 *  "[Unbranded]" のようなプレースホルダー語を実際のタイトルへ出力してしまう症状の
 *  機械ガード。プレースホルダー語・空の角括弧[]を削るだけで、言い換えは一切しない。
 *  単語境界マッチのため一部一致（例: "Genericon"）は誤爆しない。
 *  除去の結果が空文字になる場合は、黙って全消ししないよう元の文字列（前後空白のみ整形）
 *  をそのまま返す。 */
function sanitizeBrandPlaceholder(text) {
  var s = String(text || '');
  if (!s) return s;
  var out = s
    .replace(/\[\s*Unbranded\s*\]/gi, '')
    .replace(/\[\s*No\s*Brand\s*\]/gi, '')
    .replace(/\[\s*Generic(?:\s+brand)?\s*\]/gi, '')
    .replace(/\bUnbranded\b/gi, '')
    .replace(/\bNo\s+Brand\b/gi, '')
    .replace(/\bGeneric\s+brand\b/gi, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out || s.replace(/\s+/g, ' ').trim();
}

/** Open USITC HTS search for the current code, or alert if no code set. */
function openVerifyHts() {
  var code = (state.leafData && state.leafData.htsus) ? state.leafData.htsus : '';
  if (!code) {
    alert('先にコードを決めてください');
    return;
  }
  var dotted = dotCode(code);
  var url = 'https://hts.usitc.gov/search?query=' + encodeURIComponent(dotted);
  chrome.tabs.create({ url: url });
}

/** Open CBP CROSS rulings home page. */
function openVerifyCross() {
  chrome.tabs.create({ url: 'https://rulings.cbp.gov/home' });
}

// -------------------------------------------------------
// データロード（起動時: flows.json + chapter_index.json のみ）
// -------------------------------------------------------
function loadFlows(cb) {
  fetch(chrome.runtime.getURL('data/flows.json'))
    .then(function(r){ return r.json(); })
    .then(function(d){ state.flows = d; cb(); })
    .catch(function(e){ console.error('flows.json load error', e); });
}

function loadChapterIndex(cb) {
  fetch(chrome.runtime.getURL('data/chapter_index.json'))
    .then(function(r){ return r.json(); })
    .then(function(d){ state.chapterIndex = d; if (cb) cb(); })
    .catch(function(e){ console.error('chapter_index.json load error', e); if (cb) cb(); });
}

// -------------------------------------------------------
// 遅延ロード: search_index.json（初回アクセス時のみ）
// -------------------------------------------------------
function ensureSearchIndex(cb) {
  // Already loaded
  if (state.searchIndex && state.searchMap) {
    cb();
    return;
  }
  // Queue callback if already loading
  if (state.searchIndexLoading) {
    state.searchIndexCallbacks.push(cb);
    return;
  }

  state.searchIndexLoading = true;
  fetch(chrome.runtime.getURL('data/search_index.json'))
    .then(function(r){ return r.json(); })
    .then(function(d){
      state.searchIndex = d;
      // Build lookup map: normalizeHtsno(h) -> {d, g}
      state.searchMap = new Map();
      // 10桁の統計品目番号を持つ8桁コード（＝下に枝がある＝8桁単独では葉ではない）の集合。
      // ここに無い8桁コードは公式データが8桁までしか持たない行（verifyHtsCode()が使う）。
      state.eightDigitParents = new Set();
      d.forEach(function(item) {
        if (item.h) {
          var nc = normalizeHtsno(item.h);
          state.searchMap.set(nc, { d: item.d, g: item.g });
          if (nc.length === 10) {
            state.eightDigitParents.add(nc.substring(0, 8));
          }
        }
      });
      state.searchIndexLoading = false;
      // Fire all queued callbacks
      var cbs = state.searchIndexCallbacks.splice(0);
      cb();
      cbs.forEach(function(fn){ fn(); });
    })
    .catch(function(e) {
      console.error('search_index.json load error', e);
      state.searchIndexLoading = false;
      // Fallback: try hts_seed.json
      fetch(chrome.runtime.getURL('data/hts_seed.json'))
        .then(function(r){ return r.json(); })
        .then(function(d){
          state.searchIndex = d.map(function(r){
            return { h: r.htsno || '', d: r.description || '', c: '', g: r.general || '' };
          });
          state.searchMap = new Map();
          state.eightDigitParents = new Set();
          state.searchIndex.forEach(function(item){
            if (item.h) {
              var nc = normalizeHtsno(item.h);
              state.searchMap.set(nc, { d: item.d, g: item.g });
              if (nc.length === 10) state.eightDigitParents.add(nc.substring(0, 8));
            }
          });
          cb();
          var cbs = state.searchIndexCallbacks.splice(0);
          cbs.forEach(function(fn){ fn(); });
        })
        .catch(function(){
          state.searchIndex = [];
          state.searchMap = new Map();
          state.eightDigitParents = new Set();
          cb();
          var cbs = state.searchIndexCallbacks.splice(0);
          cbs.forEach(function(fn){ fn(); });
        });
    });
}

// -------------------------------------------------------
// 遅延ロード: hts_stat_suffix.json（第91類など、公式HTSが8桁までしか持たない行の
// 統計品目番号テーブル。初回アクセス時のみ。ensureSearchIndex()と同じパターン）
// -------------------------------------------------------
function ensureStatSuffix(cb) {
  if (state.statSuffixMap) { cb(); return; }
  if (state.statSuffixLoading) { state.statSuffixCallbacks.push(cb); return; }
  state.statSuffixLoading = true;
  fetch(chrome.runtime.getURL('data/hts_stat_suffix.json'))
    .then(function(r){ return r.json(); })
    .then(function(d){
      state.statSuffixMap = d || {};
      state.statSuffixLoading = false;
      cb();
      var cbs = state.statSuffixCallbacks.splice(0);
      cbs.forEach(function(fn){ fn(); });
    })
    .catch(function(e){
      console.error('hts_stat_suffix.json load error', e);
      state.statSuffixMap = {};
      state.statSuffixLoading = false;
      cb();
      var cbs = state.statSuffixCallbacks.splice(0);
      cbs.forEach(function(fn){ fn(); });
    });
}

// -------------------------------------------------------
// 別名辞書ロード
// -------------------------------------------------------
function ensureAliases(cb) {
  if (state.aliases) { cb(); return; }
  if (state.aliasesLoading) { state.aliasesCallbacks.push(cb); return; }
  state.aliasesLoading = true;
  fetch(chrome.runtime.getURL('data/aliases.json'))
    .then(function(r) { return r.json(); })
    .then(function(d) {
      state.aliases = d;
      state.aliasesLoading = false;
      cb();
      var cbs = state.aliasesCallbacks.splice(0);
      cbs.forEach(function(fn) { fn(); });
    })
    .catch(function() {
      state.aliases = {};
      state.aliasesLoading = false;
      cb();
      var cbs = state.aliasesCallbacks.splice(0);
      cbs.forEach(function(fn) { fn(); });
    });
}

// -------------------------------------------------------
// カテゴリリスト構築
// -------------------------------------------------------
function buildCategoryList() {
  var list = document.getElementById('categoryList');
  list.innerHTML = '';
  if (!state.flows) return;
  state.flows.categories.forEach(function(cat) {
    var btn = document.createElement('button');
    btn.className = 'category-btn';
    btn.innerHTML = escapeHtml(cat.label) +
      '<span class="category-chapter">Ch.' + escapeHtml(String(cat.chapter)) + '</span>';
    btn.addEventListener('click', function() {
      startWizard(cat);
    });
    list.appendChild(btn);
  });
}

// -------------------------------------------------------
// ウィザード
// -------------------------------------------------------
function startWizard(cat) {
  state.currentCategory = cat;
  state.wizardHistory = [];
  state.currentNodeId = cat.start;
  state.leafKey = null;
  state.leafData = null;
  clearAiUnverified();

  document.getElementById('wizardTitle').textContent =
    cat.label.length > 20 ? cat.label.substring(0, 20) + '…' : cat.label;

  showSection('sectionWizard');
  renderWizardNode(state.currentNodeId);
}

function renderWizardNode(nodeId) {
  var node = state.flows.nodes[nodeId];
  if (!node) {
    showMessage(document.getElementById('wizardProgress'), 'error',
      'ノード ' + nodeId + ' が見つかりません。flows.json を確認してください。');
    return;
  }

  updateWizardProgress();

  var body = document.getElementById('wizardBody');
  body.innerHTML = '';

  // パンくず
  if (state.wizardHistory.length > 0) {
    var bc = document.createElement('div');
    bc.className = 'wiz-breadcrumb';
    bc.textContent = state.wizardHistory.map(function(h) {
      return h.answerLabel;
    }).join(' › ');
    body.appendChild(bc);
  }

  // 質問
  var q = document.createElement('div');
  q.className = 'wiz-question';
  q.textContent = node.question;
  body.appendChild(q);

  // 選択肢
  var ansDiv = document.createElement('div');
  ansDiv.className = 'wiz-answers';
  node.answers.forEach(function(ans) {
    var btn = document.createElement('button');
    btn.className = 'wiz-answer-btn';
    btn.textContent = ans.label;
    btn.addEventListener('click', function() {
      handleAnswer(nodeId, node, ans);
    });
    ansDiv.appendChild(btn);
  });
  body.appendChild(ansDiv);

  // 戻るボタン
  if (state.wizardHistory.length > 0) {
    var backBtn = document.createElement('button');
    backBtn.className = 'wiz-back-btn';
    backBtn.textContent = '← 前の質問に戻る';
    backBtn.addEventListener('click', function() {
      goBackWizard();
    });
    body.appendChild(backBtn);
  }
}

function handleAnswer(nodeId, node, ans) {
  // 履歴に追加
  state.wizardHistory.push({
    nodeId: nodeId,
    question: node.question,
    answerLabel: ans.label,
    answers: node.answers
  });

  if (ans.leaf) {
    // 葉ノードに到達
    state.leafKey = ans.leaf;
    state.leafData = state.flows.leaves[ans.leaf] || null;
    state.browseChapter = null;
    clearAiUnverified();
    showResult();
  } else if (ans.next) {
    state.currentNodeId = ans.next;
    renderWizardNode(ans.next);
  }
}

function goBackWizard() {
  if (state.wizardHistory.length === 0) return;
  state.wizardHistory.pop();
  if (state.wizardHistory.length === 0) {
    state.currentNodeId = state.currentCategory.start;
    renderWizardNode(state.currentNodeId);
  } else {
    var prev = state.wizardHistory[state.wizardHistory.length - 1];
    state.currentNodeId = prev.nodeId;
    renderWizardNode(prev.nodeId);
  }
}

function updateWizardProgress() {
  var steps = state.wizardHistory.length + 1;
  document.getElementById('wizardProgress').textContent =
    'ステップ ' + steps + ' — ' + (state.currentCategory ? state.currentCategory.label : '');
}

// -------------------------------------------------------
// 結果表示
// -------------------------------------------------------
function showResult() {
  var leaf = state.leafData;
  if (!leaf) {
    alert('このコードのデータが見つかりませんでした。キーワード検索か手動入力をお使いください。');
    return;
  }

  document.getElementById('resultHtsus').textContent = stripDots(leaf.htsus || state.leafKey || '');
  document.getElementById('resultHs6').textContent = stripDots(leaf.hs6 || '');
  document.getElementById('resultDesc').textContent = leaf.desc || '';
  document.getElementById('resultDuty').textContent = leaf.duty || '(情報なし)';
  document.getElementById('manualHtsus').value = stripDots(leaf.htsus || '');

  // 入力フィールドをクリア
  document.getElementById('inputBrand').value = state.brand || '';
  document.getElementById('inputModel').value = state.model || '';
  var condSel = document.getElementById('inputCondition'); if (condSel && state.condition) condSel.value = state.condition;
  document.getElementById('inputTitle').value = '';
  document.getElementById('inputCountry').value = state.country || '';
  document.getElementById('inputQty').value = state.qty || 1;
  document.getElementById('inputValue').value = state.value || '';
  document.getElementById('inputCurrency').value = state.currency || 'USD';
  restoreDvUi();

  showSection('sectionResult');
  saveProgress();
  renderCpscAlert(stripDots(leaf.htsus || state.leafKey || ''));
  updateHtsStatSuffixDisplay();
}

// -------------------------------------------------------
// 申告価格の計算（販売価格 − 送料）— DOM連携
// -------------------------------------------------------

/** カンマ区切りの円表示（UI表示専用。formatDeclaredValueNote()内のformatJpy()とは
 *  独立しているが、テストの対象外なので依存させて構わない）。 */
function dvFormatJpy(n) {
  var v = Math.round(Number(n) || 0);
  var neg = v < 0;
  v = Math.abs(v);
  var s = String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + s;
}

function dvReadInputs() {
  return {
    rate:       document.getElementById('dvRate').value,
    salePrice:  document.getElementById('dvSalePrice').value,
    freightJpy: document.getElementById('dvFreightJpy').value,
    peakJpy:    document.getElementById('dvPeakJpy').value,
    fuelJpy:    document.getElementById('dvFuelJpy').value
  };
}

/** 入力値をstate.dvへ反映する。appliedフラグはここでは触らない
 *  （dvRecalc()側で必要な時だけ明示的に落とす）。 */
function dvSyncState(inputs, calc) {
  if (!state.dv) state.dv = { applied: false };
  state.dv.rate       = inputs.rate;
  state.dv.salePrice  = inputs.salePrice;
  state.dv.freightJpy = inputs.freightJpy;
  state.dv.peakJpy    = inputs.peakJpy;
  state.dv.fuelJpy    = inputs.fuelJpy;
  if (calc) {
    state.dv.shipJpy = calc.shipJpy;
    state.dv.shipUsd = calc.shipUsd;
    state.dv.declared = calc.declared;
  } else {
    state.dv.shipJpy = null;
    state.dv.shipUsd = null;
    state.dv.declared = null;
  }
}

/** 入力値から再計算し、#dvResultと#dvApplyの有効/無効を更新する。
 *  resetApplied を false で呼ぶと「反映済み」フラグを落とさない
 *  （showResult()/restoreProgress()経由の再描画で使う）。それ以外
 *  （ユーザーの入力イベント）では常に反映済みフラグを落とす
 *  （Basis行と実値がズレるのを防ぐため）。 */
function dvRecalc(resetApplied) {
  var resultEl = document.getElementById('dvResult');
  var applyBtn = document.getElementById('dvApply');
  var copyBtn = document.getElementById('dvCopy');
  if (!resultEl || !applyBtn) return;

  if (resetApplied !== false && state.dv && state.dv.applied) {
    state.dv.applied = false;
    var applyMsgReset = document.getElementById('dvApplyMsg');
    if (applyMsgReset) applyMsgReset.textContent = '';
  }

  var inputs = dvReadInputs();

  if (inputs.salePrice === '') {
    resultEl.className = 'dv-result dv-result-error';
    resultEl.textContent = '実際の販売価格（USD）を入力してください。';
    applyBtn.disabled = true;
    if (copyBtn) copyBtn.disabled = true;
    dvSyncState(inputs, null);
    return;
  }

  var shipJpy = sumShippingJpy(inputs.freightJpy, inputs.peakJpy, inputs.fuelJpy);
  if (isNaN(shipJpy)) {
    resultEl.className = 'dv-result dv-result-error';
    resultEl.textContent = '送料の内訳に負の値は入力できません。';
    applyBtn.disabled = true;
    if (copyBtn) copyBtn.disabled = true;
    dvSyncState(inputs, null);
    return;
  }

  var dv = computeDeclaredValue(inputs.salePrice, shipJpy, inputs.rate);

  if (!dv.ok) {
    var msgMap = {
      invalid_rate:       '為替レートが正しくありません（0より大きい数値を入力してください）。',
      invalid_price:      '販売価格が正しくありません。',
      invalid_ship:        '送料の内訳（円）を入力してください（3欄の合計が0円です）。',
      ship_exceeds_price: '送料（USD換算）が販売価格を超えています。金額を見直してください。'
    };
    resultEl.className = 'dv-result dv-result-error';
    resultEl.textContent = msgMap[dv.reason] || '入力内容を確認してください。';
    applyBtn.disabled = true;
    if (copyBtn) copyBtn.disabled = true;
    dvSyncState(inputs, null);
    return;
  }

  resultEl.className = 'dv-result dv-result-ok';
  resultEl.textContent =
    '送料合計 ' + dvFormatJpy(shipJpy) + ' 円 = ' + dv.shipUsd.toFixed(2) + ' USD / ' +
    '商品代金（申告価格）= ' + dv.declared.toFixed(2) + ' USD';
  applyBtn.disabled = false;
  if (copyBtn) copyBtn.disabled = false;

  dvSyncState(inputs, { shipJpy: shipJpy, shipUsd: dv.shipUsd, declared: dv.declared });
}

/** 「申告価格をコピー」ボタンの処理。state.dv.declaredを小数2桁の文字列
 *  （通貨記号・USD表記なし、数字のみ）でクリップボードへコピーする。
 *  navigator.clipboard.writeTextが使えない/失敗した場合は、非表示textarea＋
 *  document.execCommand('copy')でフォールバックする。 */
function dvCopyDeclaredValue() {
  if (!state.dv || state.dv.declared === null || state.dv.declared === undefined) return;
  var copyBtn = document.getElementById('dvCopy');
  if (!copyBtn || copyBtn.disabled) return;

  var text = state.dv.declared.toFixed(2);
  var applyMsg = document.getElementById('dvApplyMsg');

  function onCopySuccess() {
    if (applyMsg) {
      applyMsg.textContent = text + ' をコピーしました。CPaSSの(申告)単価に貼り付けてください。';
      applyMsg.style.color = '#1b5e20';
    }
  }

  function onCopyFailure() {
    if (applyMsg) {
      applyMsg.textContent = 'コピーできませんでした。';
      applyMsg.style.color = '#b71c1c';
    }
  }

  function fallbackCopy() {
    try {
      var textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (ok) { onCopySuccess(); } else { onCopyFailure(); }
    } catch (e) {
      onCopyFailure();
    }
  }

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(onCopySuccess).catch(fallbackCopy);
  } else {
    fallbackCopy();
  }
}

/** 結果画面を開いた時（新規／保存復元とも）にstate.dvの内容をDOMへ書き戻す。 */
function restoreDvUi() {
  var rateEl = document.getElementById('dvRate');
  if (!rateEl) return; // 念のためガード（要素未定義な旧HTML等）

  var dv = state.dv;
  rateEl.value = (dv && dv.rate !== null && dv.rate !== undefined) ? dv.rate : '';
  document.getElementById('dvSalePrice').value  = (dv && dv.salePrice  !== null && dv.salePrice  !== undefined) ? dv.salePrice  : '';
  document.getElementById('dvFreightJpy').value = (dv && dv.freightJpy !== null && dv.freightJpy !== undefined) ? dv.freightJpy : '';
  document.getElementById('dvPeakJpy').value    = (dv && dv.peakJpy    !== null && dv.peakJpy    !== undefined) ? dv.peakJpy    : '';
  document.getElementById('dvFuelJpy').value    = (dv && dv.fuelJpy    !== null && dv.fuelJpy    !== undefined) ? dv.fuelJpy    : '';

  var infoEl = document.getElementById('dvRateInfo');
  if (infoEl) {
    if (dv && dv.rateSource === 'ECB' && dv.rateDate) {
      infoEl.textContent = '1 USD = ' + Number(dv.rate).toFixed(2) + ' 円（欧州中央銀行 参考レート ' +
        dv.rateDate + '）。土日祝は直前営業日のレートが表示されます。';
      infoEl.style.color = '#666';
    } else if (dv && dv.rateSource === 'manual') {
      infoEl.textContent = '手入力のレートを使用します。';
      infoEl.style.color = '#666';
    } else {
      infoEl.textContent = '';
    }
  }

  var applyMsg = document.getElementById('dvApplyMsg');
  if (applyMsg) applyMsg.textContent = (dv && dv.applied) ? '反映済みです。' : '';

  dvRecalc(false);
}

/** 欧州中央銀行の参考レート（frankfurter.dev）を取得する。10秒タイムアウト。
 *  cb(err, { rate, date }) */
function fetchEcbRateJpy(cb) {
  var hasAbort = (typeof AbortController !== 'undefined');
  var controller = hasAbort ? new AbortController() : null;
  var timeoutId = null;
  if (controller) {
    timeoutId = setTimeout(function() { controller.abort(); }, 10000);
  }
  var opts = controller ? { signal: controller.signal } : {};

  fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY', opts)
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(data) {
      if (timeoutId) clearTimeout(timeoutId);
      var rate = data && data.rates && data.rates.JPY;
      var date = data && data.date;
      if (!isFinite(Number(rate)) || Number(rate) <= 0 || !date) {
        throw new Error('為替レートの取得結果が不正でした');
      }
      cb(null, { rate: Number(rate), date: date });
    })
    .catch(function(e) {
      if (timeoutId) clearTimeout(timeoutId);
      var isAbort = e && (e.name === 'AbortError');
      var msg = isAbort
        ? 'タイムアウトしました（10秒）。手入力してください。'
        : ('為替レートの取得に失敗しました: ' + (e && e.message ? e.message : e) + '。手入力してください。');
      cb(new Error(msg), null);
    });
}

// 与えられたコードが flows に登録済みの直接コード葉なら、そのテンプレを返す（未登録なら汎用）
function templateForCode(clean) {
  var lf = (state.flows && state.flows.leaves) ? state.flows.leaves[clean] : null;
  return (lf && lf.title_template) ? lf.title_template : '{brand} Item';
}

function generateTitle() {
  var leaf = state.leafData;
  if (!leaf) return '';
  var template = leaf.title_template || '{brand} Item';
  var hasCondition = template.indexOf('{condition}') !== -1;
  // {condition}入りテンプレ（コレクター帯）はブランド未入力でも 'Used' を入れない（状態語が別途入るため重複防止）
  var brand = document.getElementById('inputBrand').value.trim() || (hasCondition ? '' : 'Used');
  var model = document.getElementById('inputModel').value.trim();
  var condEl = document.getElementById('inputCondition');
  var condition = condEl ? condEl.value : 'Pre-Owned';
  var title = template.replace(/{condition}/g, condition).replace(/{brand}/g, brand).replace(/{model}/g, model);
  title = title.replace(/{strap_material}/g, 'Leather/Metal');
  title = title.replace(/{item_type}/g, 'Jewelry');
  if (model && title.indexOf(model) === -1) {
    title = title + ' ' + model;
  }
  return title.replace(/\s+/g, ' ').trim();
}

// -------------------------------------------------------
// キーワード検索（search_index.json 全98章対象 + 別名辞書）
// -------------------------------------------------------
function doSearch(keyword) {
  keyword = keyword.trim().toLowerCase();
  if (!keyword) return;

  var container = document.getElementById('searchResults');
  container.innerHTML = '<div class="search-no-results">検索中…</div>';
  container.style.display = '';

  // search_index と aliases を両方ロードしてから検索実行
  ensureSearchIndex(function() {
    ensureAliases(function() {
      if (!state.searchIndex || state.searchIndex.length === 0) {
        container.innerHTML = '<div class="search-no-results">検索データが読み込めませんでした。</div>';
        return;
      }

      // --- (1) 別名辞書ヒット（先頭に追加） ---
      var seenCodes = {};  // 重複排除用: 正規化コード -> true
      var aliasResults = [];
      var aliases = state.aliases || {};
      // 完全一致: keyword がそのまま alias キー
      // 部分一致: keyword がキーを含む or キーが keyword を含む
      Object.keys(aliases).forEach(function(aliasKey) {
        if (aliasKey === '_comment') return;
        var matched = (aliasKey === keyword) ||
                      (aliasKey.indexOf(keyword) !== -1) ||
                      (keyword.indexOf(aliasKey) !== -1);
        if (!matched) return;
        var codes = aliases[aliasKey];
        if (!Array.isArray(codes)) return;
        codes.forEach(function(nc) {
          if (seenCodes[nc]) return;
          var mapEntry = state.searchMap ? state.searchMap.get(nc) : null;
          if (!mapEntry) return;
          seenCodes[nc] = true;
          // search_index の元エントリを引く（h を含む完全なオブジェクトで渡す）
          // searchMap は {d, g} のみなので、h を再組み立て
          aliasResults.push({ h: nc, d: mapEntry.d, c: '', g: mapEntry.g });
        });
      });

      // --- (2) 英語説明・コード照合（既存ロジック） ---
      var keywordNorm = normalizeHtsno(keyword);
      var engResults = [];
      state.searchIndex.forEach(function(item) {
        if (!item.h) return;
        var nc = normalizeHtsno(item.h);
        if (seenCodes[nc]) return;  // alias 済みは除外（重複排除）
        var desc = (item.d || '').toLowerCase();
        var htsno = (item.h || '').toLowerCase();
        var htsnoNorm = normalizeHtsno(htsno);
        if (desc.indexOf(keyword) !== -1 ||
            htsno.indexOf(keyword) !== -1 ||
            (keywordNorm && htsnoNorm.indexOf(keywordNorm) !== -1)) {
          seenCodes[nc] = true;
          engResults.push(item);
        }
      });

      // 英語ヒットは 10桁コード優先でソート
      engResults.sort(function(a, b) {
        var aLen = normalizeHtsno(a.h || '').length;
        var bLen = normalizeHtsno(b.h || '').length;
        return bLen - aLen;
      });

      // alias ヒットを先頭、英語ヒットを後続に結合
      var results = aliasResults.concat(engResults);

      container.innerHTML = '';

      if (results.length === 0) {
        var div = document.createElement('div');
        div.className = 'search-no-results';
        div.textContent = '「' + keyword + '」に一致するコードが見つかりませんでした。英語キーワードもお試しください。';
        container.appendChild(div);
        return;
      }

      var shown = results.slice(0, 30);
      shown.forEach(function(item) {
        var el = document.createElement('div');
        el.className = 'search-result-item';
        el.innerHTML =
          '<div class="search-result-code">' + escapeHtml(stripDots(item.h || '')) + '</div>' +
          '<div class="search-result-desc">' + escapeHtml(item.d || '') + '</div>';
        el.addEventListener('click', function() {
          selectSearchResult(item);
        });
        container.appendChild(el);
      });

      if (results.length > 30) {
        var more = document.createElement('div');
        more.className = 'search-no-results';
        more.textContent = '他 ' + (results.length - 30) + ' 件（キーワードを絞ると絞り込めます）';
        container.appendChild(more);
      }
    });
  });
}

function selectSearchResult(item) {
  var htsno = item.h || '';
  var clean = normalizeHtsno(htsno);
  var hs6 = clean.substring(0, 6);

  state.leafData = {
    htsus: clean,
    hs6: hs6,
    desc: item.d || '',
    duty: item.g || '(情報なし)',
    title_template: templateForCode(clean)
  };
  state.leafKey = clean;
  state.currentCategory = null;
  state.browseChapter = null;
  clearAiUnverified();

  document.getElementById('searchResults').style.display = 'none';
  document.getElementById('keywordInput').value = '';

  showResult();
}

// -------------------------------------------------------
// 手動コード適用（search_index で lookup）
// -------------------------------------------------------
function applyManualCode() {
  var val = document.getElementById('manualHtsus').value.trim();
  if (!val) return;
  var clean = normalizeHtsno(val);

  // コードを変更していない場合は既存 leafData（ウィザードで選んだ種類別テンプレ）を維持し、上書きしない
  var currentClean = state.leafData ? normalizeHtsno(state.leafData.htsus || '') : '';
  if (state.leafData && state.leafData.title_template && clean === currentClean) {
    document.getElementById('resultHtsus').textContent = stripDots(state.leafData.htsus || '');
    document.getElementById('resultHs6').textContent = stripDots(state.leafData.hs6 || '');
    return;
  }

  ensureSearchIndex(function() {
    ensureStatSuffix(function() {
      // 手動でコードを適用した時点でユーザーの明示的な判断が入るため、AI由来の
      // 「未検証」状態（次へをブロックするフラグ）は見つかった/見つからなかった
      // に関わらずここで解除する（見つからない場合は下のalertで強制適用と伝える）。
      clearAiUnverified();

      // verifyHtsCode() で判定する。'exact'（そのまま公式データに存在）と
      // 'parent8'（10桁だが8桁までしか公式データが無い行の延長で、10桁の子が
      // 他に無い＝正当な10桁コード）は同じ扱いで受理する。以前は完全一致以外を
      // 一律「データベースに見つかりませんでした」としていたため、
      // 9102.29.60.10 のような正しい10桁コードを手入力しても強制的に
      // 「手動入力（未確認）」扱いになってしまっていた。
      var vr = verifyHtsCode(clean);
      var knownShort = (vr.status === 'short' && vr.found);

      if (vr.status === 'exact' || vr.status === 'parent8' || knownShort) {
        state.leafData = {
          htsus: vr.code,
          hs6: vr.code.length >= 6 ? vr.code.substring(0, 6) : vr.code,
          desc: vr.desc || '',
          duty: vr.duty || '(情報なし)',
          title_template: templateForCode(vr.code)
        };
        state.leafKey = vr.code;
      } else {
        // コードがデータにない場合でも手動で設定
        state.leafData = state.leafData || {};
        state.leafData.htsus = clean || val;
        state.leafData.hs6 = clean.length >= 6 ? clean.substring(0, 6) : clean;
        alert('このコードはデータベースに見つかりませんでした。手動入力として処理します。');
      }
      document.getElementById('resultHtsus').textContent = stripDots(state.leafData.htsus);
      document.getElementById('resultHs6').textContent = stripDots(state.leafData.hs6 || '');
      if (vr.status === 'exact' || vr.status === 'parent8' || knownShort) {
        document.getElementById('resultDesc').textContent = state.leafData.desc;
        document.getElementById('resultDuty').textContent = state.leafData.duty;
      }
      renderCpscAlert(state.leafData.htsus || '');
      updateHtsStatSuffixDisplay();
    });
  });
}

// -------------------------------------------------------
// 章ブラウズ — Step A: 章リスト
// -------------------------------------------------------
function showBrowse() {
  state.browseChapter = null;
  state.browseChapterData = null;
  document.getElementById('browseTitle').textContent = '章から探す';
  document.getElementById('browseStepA').style.display = '';
  document.getElementById('browseStepB').style.display = 'none';
  document.getElementById('chapterFilterInput').value = '';
  renderChapterList('');
  showSection('sectionBrowse');
}

function renderChapterList(filter) {
  var list = document.getElementById('chapterList');
  list.innerHTML = '';
  if (!state.chapterIndex) {
    list.innerHTML = '<div class="search-no-results">章リストが読み込めませんでした。</div>';
    return;
  }
  var filterLow = filter.toLowerCase().trim();
  var shown = 0;
  state.chapterIndex.forEach(function(ch) {
    var chNum = ch.chapter || '';
    var chTitle = ch.title || '';
    if (filterLow) {
      var numMatch = chNum.indexOf(filterLow) !== -1;
      var titleMatch = chTitle.toLowerCase().indexOf(filterLow) !== -1;
      if (!numMatch && !titleMatch) return;
    }
    var item = document.createElement('div');
    item.className = 'chapter-item';
    item.innerHTML =
      '<span class="chapter-item-label">第' + escapeHtml(chNum) + '章 ' + escapeHtml(chTitle) + '</span>' +
      '<span class="chapter-item-count">' + (ch.count || 0) + '行</span>';
    item.addEventListener('click', function() {
      openChapterTree(ch);
    });
    list.appendChild(item);
    shown++;
  });
  if (shown === 0) {
    list.innerHTML = '<div class="search-no-results">「' + escapeHtml(filter) + '」に一致する章が見つかりませんでした。</div>';
  }
}

// -------------------------------------------------------
// 章ブラウズ — Step B: 章内ツリー
// -------------------------------------------------------
function openChapterTree(ch) {
  state.browseChapter = ch;
  document.getElementById('browseTitle').textContent = '第' + ch.chapter + '章';
  document.getElementById('browseChapterTitle').textContent = '第' + ch.chapter + '章: ' + ch.title;
  document.getElementById('browseStepA').style.display = 'none';
  document.getElementById('browseStepB').style.display = '';

  var treeDiv = document.getElementById('browseTree');
  treeDiv.innerHTML = '<div class="search-no-results">読み込み中…</div>';

  // Lazy-load chapter data
  var chNum = ch.chapter;
  fetch(chrome.runtime.getURL('data/chapters/ch' + chNum + '.json'))
    .then(function(r){ return r.json(); })
    .then(function(data){
      state.browseChapterData = data;
      renderTree(treeDiv, data);
    })
    .catch(function(e){
      console.error('ch' + chNum + '.json load error', e);
      treeDiv.innerHTML = '<div class="search-no-results">データの読み込みに失敗しました。</div>';
    });
}

/**
 * renderTree — indent値でグループ分けして collapsible ツリーを構築。
 * indent=0 をトップレベルとし、各行を親-子関係で DOM に構築する。
 * 初期状態はトップレベル（indent=0/1）のみ表示、それ以下は折りたたみ。
 */
function renderTree(container, rows) {
  container.innerHTML = '';

  // Build tree nodes structure
  // Each node: { row, children: [], parentEl: null, childrenEl: null }
  var treeNodes = rows.map(function(row) {
    return { row: row, children: [], el: null, childrenEl: null, expanded: false };
  });

  // Assign children via indent levels
  // Stack-based approach: maintain a stack per indent level
  var stack = []; // [{indent, node}]
  treeNodes.forEach(function(node) {
    var indent = parseInt(node.row.indent || '0', 10);
    // Pop stack until top has indent < current
    while (stack.length > 0 && stack[stack.length-1].indent >= indent) {
      stack.pop();
    }
    if (stack.length > 0) {
      stack[stack.length-1].node.children.push(node);
    }
    stack.push({ indent: indent, node: node });
  });

  // Find root nodes (those without a parent in the tree)
  // Root nodes are those at indent 0, or if no indent-0 rows exist, the minimum indent
  var rootNodes = [];
  treeNodes.forEach(function(node) {
    node._isChild = false;
  });
  treeNodes.forEach(function(node) {
    node.children.forEach(function(child) {
      child._isChild = true;
    });
  });
  treeNodes.forEach(function(node) {
    if (!node._isChild) rootNodes.push(node);
  });

  // Render root nodes into container — cap at 500 for performance (ch99 etc.)
  var ROOT_CAP = 500;
  var initialRoots = rootNodes.length > ROOT_CAP ? rootNodes.slice(0, ROOT_CAP) : rootNodes;
  initialRoots.forEach(function(node) {
    renderTreeNode(container, node, 0);
  });

  if (rootNodes.length > ROOT_CAP) {
    var remaining = rootNodes.length - ROOT_CAP;
    var showAllBtn = document.createElement('button');
    showAllBtn.className = 'btn btn-ghost btn-sm';
    showAllBtn.style.margin = '8px 0';
    showAllBtn.textContent = 'すべて表示（残り ' + remaining + ' 件）';
    showAllBtn.addEventListener('click', function() {
      showAllBtn.remove();
      rootNodes.slice(ROOT_CAP).forEach(function(node) {
        renderTreeNode(container, node, 0);
      });
    });
    container.appendChild(showAllBtn);
  }
}

function renderTreeNode(parentEl, node, depth) {
  var row = node.row;
  var hasChildren = node.children.length > 0;
  var htsno = row.htsno || '';
  var clean = normalizeHtsno(htsno);
  var desc = row.description || '';
  var general = row.general || '';
  var hasCode = htsno.trim() !== '';

  // Determine if this is a "recommended" (leaf/full) code
  // 10-digit or 8-digit codes are the deepest selectable codes
  var isRecommended = hasCode && clean.length >= 8;

  // Build row element
  var rowEl = document.createElement('div');
  rowEl.className = 'tree-row';
  if (hasChildren) rowEl.classList.add('tree-expandable');
  if (!hasCode) rowEl.classList.add('tree-heading-row');
  if (isRecommended) rowEl.classList.add('tree-recommended');

  // Indent via padding
  var indentPx = depth * 14;
  rowEl.style.paddingLeft = (8 + indentPx) + 'px';

  // Toggle icon
  var toggleEl = document.createElement('span');
  toggleEl.className = 'tree-toggle';
  if (hasChildren) {
    toggleEl.textContent = '▶';
  } else {
    toggleEl.textContent = '';
  }
  rowEl.appendChild(toggleEl);

  // Code display
  var codeEl = document.createElement('span');
  codeEl.className = 'tree-code';
  codeEl.textContent = hasCode ? stripDots(htsno) : '';
  rowEl.appendChild(codeEl);

  // Description
  var descEl = document.createElement('span');
  descEl.className = 'tree-desc';
  descEl.textContent = desc;
  rowEl.appendChild(descEl);

  // Select button (only for rows with a code)
  if (hasCode) {
    var selBtn = document.createElement('button');
    selBtn.className = 'tree-select-btn';
    selBtn.textContent = '選択';
    selBtn.title = 'このコードで進む';
    selBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      selectTreeCode(htsno, desc, general);
    });
    rowEl.appendChild(selBtn);
  }

  // Expand/collapse on row click (for expandable rows)
  if (hasChildren) {
    var childrenEl = document.createElement('div');
    childrenEl.className = 'tree-children';
    childrenEl.style.display = 'none';
    node.expanded = false;
    node.childrenEl = childrenEl;
    node.toggleEl = toggleEl;

    rowEl.addEventListener('click', function(e) {
      if (e.target.classList.contains('tree-select-btn')) return;
      if (!node.expanded) {
        // Lazy-render children on first expand
        if (childrenEl.childNodes.length === 0) {
          node.children.forEach(function(child) {
            renderTreeNode(childrenEl, child, depth + 1);
          });
        }
        childrenEl.style.display = '';
        toggleEl.textContent = '▼';
        node.expanded = true;
      } else {
        childrenEl.style.display = 'none';
        toggleEl.textContent = '▶';
        node.expanded = false;
      }
    });

    parentEl.appendChild(rowEl);
    parentEl.appendChild(childrenEl);
  } else {
    parentEl.appendChild(rowEl);
  }
}

function selectTreeCode(htsno, desc, general) {
  var clean = normalizeHtsno(htsno);
  var hs6 = clean.substring(0, 6);

  state.leafData = {
    htsus: clean,
    hs6: hs6,
    desc: desc || '',
    duty: general || '(情報なし)',
    title_template: templateForCode(clean)
  };
  state.leafKey = clean;
  state.currentCategory = null;
  clearAiUnverified();

  showResult();
}

// -------------------------------------------------------
// CPSC eFiling 対応機能（v1.1.0）
// 機能A: 600リスト照合アラート
// 機能B: CPSC判定サブウィザード
// 機能C: Regulatory Robotガイド
// -------------------------------------------------------

/** CPSC規制マッピング（参考のみ・断定禁止） */
var CPSC_STANDARDS = {
  toys:                       ['ASTM F963 (16 CFR Part 1250)／玩具安全', '16 CFR Part 1501／小部品', '16 CFR Part 1303／鉛塗料（塗装あり）', '16 CFR Part 1500／有害物質'],
  clothing:                   ['16 CFR Part 1610／可燃性', '16 CFR Part 1615・1616／子ども用寝巻き・パジャマ', '装飾金具等の鉛含有'],
  child_chairs:               ['耐久型育児製品 16 CFR Part 1231等', '鉛 16 CFR Part 1303', '小部品規制', 'トラッキングラベル'],
  carriages_and_strollers:    ['16 CFR Part 1227'],
  infant_sleep_products:      ['16 CFR Part 1236（Safe Sleep規則）'],
  pacifiers:                  ['16 CFR Part 1511'],
  other_childrens_furniture:  ['鉛 16 CFR Part 1303', '小部品規制', 'トラッキングラベル'],
  mattresses:                 ['16 CFR Part 1632・1633／可燃性'],
  carpets_and_rugs:           ['16 CFR Part 1630・1631／可燃性'],
  bicycle_helmets:            ['16 CFR Part 1203'],
  bicycles:                   ['16 CFR Part 1512'],
  cigarette_lighters:         ['16 CFR Part 1210（チャイルドレジスタント）'],
  button_cell_batteries:      ["Reese's Law（16 CFR Part 1263）"],
  imitation_jewelry:          ['鉛・カドミウム（CPSIA鉛含有／16 CFR Part 1303）'],
  shoes:                      ['16 CFR Part 1610／可燃性（繊維製）'],
  atvs:                       ['16 CFR Part 1420'],
  gates_and_enclosures:       ['育児用ゲート ASTM（16 CFR Part 1239等）'],
  fireworks:                  ['16 CFR Part 1500・1507'],
  matchbooks:                 ['16 CFR Part 1202'],
  drywall:                    ['CPSC石膏ボード規則'],
  lawn_mowers:                ['16 CFR Part 1205'],
  poison_prevention_packaging:['PPPA 16 CFR Part 1700'],
  cb_antennae:                ['16 CFR Part 1402']
};

/** 児童製品のみのカテゴリ（13歳以上なら児童規制は不適用→参考表示に格下げ） */
var CPSC_CHILDRENS_ONLY = ['toys', 'child_chairs', 'carriages_and_strollers',
  'infant_sleep_products', 'pacifiers', 'other_childrens_furniture'];

/** 対象年齢に関係なく規制が適用される一般製品カテゴリ */
var CPSC_GENERAL = ['mattresses', 'carpets_and_rugs', 'bicycle_helmets', 'bicycles',
  'cigarette_lighters', 'button_cell_batteries', 'shoes', 'lawn_mowers', 'atvs',
  'cb_antennae', 'fireworks', 'matchbooks', 'drywall', 'gates_and_enclosures',
  'poison_prevention_packaging'];
// clothing と imitation_jewelry は個別扱い

/** CPSCデータロード（起動時） */
function loadCpscData() {
  fetch(chrome.runtime.getURL('data/cpsc_efiling_hts.json'))
    .then(function(r) { return r.json(); })
    .then(function(d) { state.cpsc = d; })
    .catch(function(e) { console.error('cpsc_efiling_hts.json load error', e); });
}

/**
 * 機能A: cpscCheck(code10) — 10桁コードをCPSC対象リストと照合
 * @returns {{level:'red'|'yellow'|'gray', catKey, nameJa, certHint, chapter}}
 */
function cpscCheck(code10) {
  var norm = normalizeHtsno(code10);
  // 10桁ガード: 不完全コードは章一致による誤yellowを避け gray とする
  if (norm.length !== 10) {
    return { level: 'gray', catKey: null, nameJa: null, certHint: null, chapter: '' };
  }
  var chapter = norm.substring(0, 2);
  if (!state.cpsc) return { level: 'gray', catKey: null, nameJa: null, certHint: null, chapter: chapter };

  // 1. byCode で完全一致（red）
  var catKey = (state.cpsc.byCode && norm) ? (state.cpsc.byCode[norm] || null) : null;
  if (catKey) {
    var cat = null;
    (state.cpsc.categories || []).forEach(function(c) { if (c.key === catKey) cat = c; });
    return {
      level: 'red',
      catKey: catKey,
      nameJa: cat ? cat.name_ja : catKey,
      certHint: cat ? cat.cert_hint : null,
      chapter: chapter
    };
  }

  // 2. 章（2桁）で部分一致（yellow）
  var chapMatch = !!(state.cpsc.chapters && chapter &&
    state.cpsc.chapters.indexOf(chapter) !== -1);
  if (chapMatch) {
    return { level: 'yellow', catKey: null, nameJa: null, certHint: null, chapter: chapter };
  }

  // 3. 不一致（gray）
  return { level: 'gray', catKey: null, nameJa: null, certHint: null, chapter: chapter };
}

/**
 * 機能A: renderCpscAlert(code10) — #cpscAlertBox に赤/黄/灰アラートを描画。
 * showResult() と applyManualCode() の両方から呼ぶ。
 */
function renderCpscAlert(code10) {
  var box = document.getElementById('cpscAlertBox');
  if (!box) return;
  box.innerHTML = '';
  if (!code10 || !state.cpsc) return;

  var r = cpscCheck(code10);
  var div = document.createElement('div');
  div.className = 'cpsc-alert cpsc-alert-' + r.level;

  var titleText, bodyText;
  if (r.level === 'red') {
    titleText = '⚠ CPSC eFiling 対象リストに該当';
    bodyText  = 'このHTSコードはCPSCの電子申告スクリーニング対象（' + (r.nameJa || r.catKey) +
                'カテゴリ）で、米国の税関で確認されます。必要な対応（適合証明の提出 か「対象外（disclaim）」申告）は、商品の対象年齢などで変わります。下の「CPSCの対象か詳しく調べる」で確認してください。';
  } else if (r.level === 'yellow') {
    titleText = '⚠ CPSC eFiling 対象の可能性';
    bodyText  = 'このコードは対象リストに一致しませんでしたが、同じHTS章（第' + r.chapter +
                '類）に対象品があります。対象かどうか・必要な対応は対象年齢などで変わります。下の判定と Regulatory Robot で確認してください。';
  } else {
    titleText = 'ℹ 600コードリストには一致しませんでした';
    bodyText  = 'ただしこのリストは全ての対象を網羅していません。対象外と断定せず、念のため確認してください。';
  }

  var titleEl = document.createElement('div');
  titleEl.className = 'cpsc-alert-title';
  titleEl.textContent = titleText;

  var bodyEl = document.createElement('div');
  bodyEl.className = 'cpsc-alert-body';
  bodyEl.textContent = bodyText;

  var btn = document.createElement('button');
  btn.className = 'btn-cpsc btn-cpsc-' + r.level;
  btn.textContent = 'CPSCの対象か詳しく調べる ▶';
  btn.addEventListener('click', function() { startCpscWizard(r); });

  var robotNote = document.createElement('div');
  robotNote.className = 'cpsc-alert-note';
  robotNote.textContent = '※最終確認はCPSC公式ツール（Regulatory Robot）で行ってください';

  var disclaimerNote = document.createElement('div');
  disclaimerNote.className = 'cpsc-alert-note';
  disclaimerNote.textContent = '最終的な分類・申告の責任は輸出者にあります。';

  div.appendChild(titleEl);
  div.appendChild(bodyEl);
  div.appendChild(btn);
  div.appendChild(robotNote);
  div.appendChild(disclaimerNote);
  box.appendChild(div);
}

// -------------------------------------------------------
// 機能B: CPSC判定サブウィザード
// -------------------------------------------------------

function startCpscWizard(cpscResult) {
  state.cpscWiz = {
    level:     cpscResult.level,
    catKey:    cpscResult.catKey,
    nameJa:    cpscResult.nameJa,
    certHint:  cpscResult.certHint,
    chapter:   cpscResult.chapter,
    step:      1,
    hasStep2:  false,
    ageGroup:  null,
    isPajamas: null,
    features:  [],
    breadcrumb: []
  };
  showSection('sectionCpscWiz');
  renderCpscWizBody();
}

function renderCpscWizBody() {
  var wiz = state.cpscWiz;
  var body = document.getElementById('cpscWizBody');
  body.innerHTML = '';

  // ステップ表示計算
  var totalSteps, displayStep;
  if (wiz.step === 1) {
    totalSteps = 3; displayStep = 1;
  } else if (wiz.step === 2) {
    totalSteps = 3; displayStep = 2;
  } else {
    totalSteps  = wiz.hasStep2 ? 3 : 2;
    displayStep = totalSteps;
  }
  document.getElementById('cpscWizProgress').textContent =
    'CPSC判定 — ステップ ' + displayStep + ' / ' + totalSteps;

  // パンくず
  var catLabel = wiz.nameJa || ('第' + wiz.chapter + '類');
  var bc = document.createElement('div');
  bc.className = 'wiz-breadcrumb';
  bc.textContent = [catLabel].concat(wiz.breadcrumb).join(' › ');
  body.appendChild(bc);

  if (wiz.step === 1) {
    renderCpscStep1(body);
  } else if (wiz.step === 2) {
    renderCpscStep2(body);
  } else {
    renderCpscStep3(body);
  }
}

function renderCpscStep1(body) {
  var q = document.createElement('div');
  q.className = 'wiz-question';
  q.textContent = 'この商品は誰向けですか？';
  body.appendChild(q);

  var ansDiv = document.createElement('div');
  ansDiv.className = 'wiz-answers';
  var choices = [
    { label: '0〜12歳向け（子ども向け）', value: '0-12' },
    { label: '13歳以上向け',              value: '13plus' }
  ];
  choices.forEach(function(ch) {
    var btn = document.createElement('button');
    btn.className = 'wiz-answer-btn';
    btn.textContent = ch.label;
    (function(val, lbl) {
      btn.addEventListener('click', function() {
        state.cpscWiz.ageGroup = val;
        state.cpscWiz.breadcrumb.push(lbl);
        var isClothingChild = (state.cpscWiz.catKey === 'clothing') && (val === '0-12');
        state.cpscWiz.hasStep2 = isClothingChild;
        state.cpscWiz.step = isClothingChild ? 2 : 3;
        renderCpscWizBody();
      });
    }(ch.value, ch.label));
    ansDiv.appendChild(btn);
  });
  body.appendChild(ansDiv);
}

function renderCpscStep2(body) {
  var q = document.createElement('div');
  q.className = 'wiz-question';
  q.textContent = '子ども用の寝巻き・パジャマですか？';
  body.appendChild(q);

  var ansDiv = document.createElement('div');
  ansDiv.className = 'wiz-answers';
  var choices = [
    { label: 'はい（寝巻き・パジャマ・ナイトウェア）', value: true },
    { label: 'いいえ（それ以外の子ども服）',           value: false }
  ];
  choices.forEach(function(ch) {
    var btn = document.createElement('button');
    btn.className = 'wiz-answer-btn';
    btn.textContent = ch.label;
    (function(val, lbl) {
      btn.addEventListener('click', function() {
        state.cpscWiz.isPajamas = val;
        state.cpscWiz.breadcrumb.push(lbl);
        state.cpscWiz.step = 3;
        renderCpscWizBody();
      });
    }(ch.value, ch.label));
    ansDiv.appendChild(btn);
  });
  body.appendChild(ansDiv);

  var backBtn = document.createElement('button');
  backBtn.className = 'wiz-back-btn';
  backBtn.textContent = '← 前の質問に戻る';
  backBtn.addEventListener('click', function() {
    state.cpscWiz.step = 1;
    state.cpscWiz.ageGroup = null;
    state.cpscWiz.hasStep2 = false;
    state.cpscWiz.breadcrumb.pop();
    renderCpscWizBody();
  });
  body.appendChild(backBtn);
}

function renderCpscStep3(body) {
  var q = document.createElement('div');
  q.className = 'wiz-question';
  q.textContent = '当てはまる特徴はどれですか？（複数可）';
  body.appendChild(q);

  var featureDefs = [
    { key: 'battery',    label: '電池・充電が必要' },
    { key: 'flammable',  label: '可燃性の素材を含む' },
    { key: 'painted',    label: '塗装・コーティングあり' },
    { key: 'smallparts', label: '小さな部品あり（3歳未満が誤飲するリスク）' },
    { key: 'none',       label: '特に当てはまらない' }
  ];

  var selected = {};
  var ansDiv = document.createElement('div');
  ansDiv.className = 'wiz-answers';

  featureDefs.forEach(function(feat) {
    var btn = document.createElement('button');
    btn.className = 'wiz-answer-btn';
    btn.setAttribute('data-feat', feat.key);
    btn.textContent = feat.label;
    (function(fkey, fbtn) {
      fbtn.addEventListener('click', function() {
        if (fkey === 'none') {
          Object.keys(selected).forEach(function(k) { delete selected[k]; });
          ansDiv.querySelectorAll('.wiz-answer-btn').forEach(function(b) {
            b.classList.remove('wiz-answer-selected');
          });
          selected['none'] = true;
          fbtn.classList.add('wiz-answer-selected');
        } else {
          delete selected['none'];
          var noneBtn = ansDiv.querySelector('[data-feat="none"]');
          if (noneBtn) noneBtn.classList.remove('wiz-answer-selected');
          if (selected[fkey]) {
            delete selected[fkey];
            fbtn.classList.remove('wiz-answer-selected');
          } else {
            selected[fkey] = true;
            fbtn.classList.add('wiz-answer-selected');
          }
        }
      });
    }(feat.key, btn));
    ansDiv.appendChild(btn);
  });
  body.appendChild(ansDiv);

  var backBtn = document.createElement('button');
  backBtn.className = 'wiz-back-btn';
  backBtn.textContent = '← 前の質問に戻る';
  backBtn.addEventListener('click', function() {
    if (state.cpscWiz.hasStep2) {
      state.cpscWiz.step = 2;
      state.cpscWiz.isPajamas = null;
      state.cpscWiz.breadcrumb.pop();
    } else {
      state.cpscWiz.step = 1;
      state.cpscWiz.ageGroup = null;
      state.cpscWiz.breadcrumb.pop();
    }
    renderCpscWizBody();
  });
  body.appendChild(backBtn);

  var doneDiv = document.createElement('div');
  doneDiv.style.marginTop = '14px';
  var doneBtn = document.createElement('button');
  doneBtn.className = 'btn btn-primary';
  doneBtn.textContent = '判定結果を見る →';
  doneBtn.addEventListener('click', function() {
    state.cpscWiz.features = Object.keys(selected);
    showCpscResult();
  });
  doneDiv.appendChild(doneBtn);
  body.appendChild(doneDiv);
}

// -------------------------------------------------------
// 機能B: 判定結果カード + 機能C: Regulatory Robotガイド
// -------------------------------------------------------

/** Q3特徴（battery/smallparts/painted/flammable）による追加規制を base 配列に重複なく加える */
function addFeatureStandards(stds) {
  var feats = (state.cpscWiz && state.cpscWiz.features) || [];
  if (feats.indexOf('painted') !== -1 &&
      stds.indexOf('16 CFR Part 1303／鉛塗料（塗装あり）') === -1) {
    stds.push('16 CFR Part 1303／鉛塗料（塗装あり）');
  }
  if (feats.indexOf('flammable') !== -1 &&
      stds.indexOf('16 CFR Part 1610／可燃性') === -1) {
    stds.push('16 CFR Part 1610／可燃性');
  }
  if (feats.indexOf('smallparts') !== -1 &&
      stds.indexOf('16 CFR Part 1501／小部品') === -1) {
    stds.push('16 CFR Part 1501／小部品');
  }
  if (feats.indexOf('battery') !== -1 &&
      stds.indexOf("16 CFR Part 1263／ボタン電池・コイン電池（Reese's Law）") === -1) {
    stds.push("16 CFR Part 1263／ボタン電池・コイン電池（Reese's Law）");
  }
  return stds;
}

/**
 * 機能B: 年齢・カテゴリ依存の判定を組み立てて返す。
 * @returns 判定オブジェクト（バッジ/主文/補足/規制リスト/参考規制）
 */
function cpscDetermine() {
  var wiz = state.cpscWiz;
  var catKey = wiz.catKey;
  var age = wiz.ageGroup; // '0-12' | '13plus'
  var isChildrensOnly = CPSC_CHILDRENS_ONLY.indexOf(catKey) !== -1;
  var isGeneral = CPSC_GENERAL.indexOf(catKey) !== -1;
  var baseRegs = (catKey && CPSC_STANDARDS[catKey]) ? CPSC_STANDARDS[catKey].slice() : [];

  var d = {
    badgeText: '', badgeColor: null,
    mainText: '',  mainColor: null,
    subText: '',   subColor: null,
    regs: [],
    refRegs: null, refRegsTitle: null
  };

  if (age === '0-12') {
    if (isGeneral) {
      d.badgeText = '製品規制の対象（児童製品）';
      d.mainText  = 'この製品規制の対象 → 一般適合証明（GCC）が必要';
      d.subText   = '子ども向けに販売する場合はCPC相当の試験が必要なこともあります';
      d.regs = addFeatureStandards(baseRegs);
    } else {
      // CHILDRENS_ONLY / clothing / imitation_jewelry
      d.badgeText = "児童製品（Children's Product）";
      d.mainText  = '児童製品 → CPC（児童製品証明書）＋第三者試験（CPSC公認ラボ）が必要';
      d.subText   = '';
      d.regs = addFeatureStandards(baseRegs);
    }
  } else {
    // 13歳以上
    if (isChildrensOnly) {
      d.badgeColor = '#F9A825';
      d.badgeText  = '13歳以上向け（児童製品ではありません）';
      d.mainColor  = '#E65100';
      d.mainText   = '児童製品ではありません（13歳以上向け）→ CPC不要';
      d.subColor   = '#BF360C';
      d.subText    = '該当する強制規制が無ければ適合証明も不要で、税関では「対象外（disclaim）」として申告できる場合があります。'
                   + 'ただし「13歳以上向け」であることを示せる根拠（商品説明・パッケージ・対象年齢表示）が必要です。'
                   + '最終確認は Regulatory Robot / CPSC で。';
      d.regs = addFeatureStandards([]);
      d.refRegsTitle = '（参考）0〜12歳向けの場合に適用される規制';
      d.refRegs = baseRegs;
    } else if (isGeneral) {
      d.badgeColor = '#F9A825';
      d.badgeText  = '製品規制の対象';
      d.mainColor  = '#E65100';
      d.mainText   = '大人向けでも、この製品規制は対象年齢に関係なく適用されます → 一般適合証明（GCC）が必要';
      d.subText    = '';
      d.regs = addFeatureStandards(baseRegs);
    } else if (catKey === 'clothing') {
      d.badgeColor = '#F9A825';
      d.badgeText  = '大人用アパレル';
      d.mainColor  = '#E65100';
      d.mainText   = '大人用アパレル → 可燃性規制（16 CFR Part 1610）の対象 → 一般適合証明（GCC）';
      d.subColor   = '#BF360C';
      d.subText    = 'ただし現在は任意フラグ運用のケースあり。最終確認はRobot/CPSC。';
      d.regs = addFeatureStandards(['16 CFR Part 1610／可燃性（※現在は任意フラグ運用）']);
    } else if (catKey === 'imitation_jewelry') {
      d.badgeColor = '#F9A825';
      d.badgeText  = '大人向けアクセサリー';
      d.mainColor  = '#E65100';
      d.mainText   = '大人向け → 通常CPC不要';
      d.subColor   = '#BF360C';
      d.subText    = '鉛・カドミウム規制は主に子ども向けです。該当する一般規制が無ければ「対象外（disclaim）」申告になりうる。最終確認はRobot/CPSCで。';
      d.regs = addFeatureStandards([]);
      d.refRegsTitle = '（参考）子ども向けの場合に適用される規制';
      d.refRegs = baseRegs;
    } else {
      // フォールバック（カテゴリ不明）
      d.badgeColor = '#F9A825';
      d.badgeText  = '一般製品（13歳以上向け）';
      d.mainColor  = '#E65100';
      d.mainText   = '対象規制があれば一般適合証明（GCC）が必要';
      d.subColor   = '#BF360C';
      d.subText    = '13歳以上向けであることを示せる根拠（パッケージ/表示/設計）が必要。最終確認はRobot/CPSCで。';
      d.regs = addFeatureStandards(baseRegs);
    }
  }
  return d;
}

/** Q3で選択した特徴を日本語ラベルの配列で返す（none/未選択は除外） */
function getSelectedFeatureLabels() {
  var feats = (state.cpscWiz && state.cpscWiz.features) || [];
  var labelMap = {
    battery:    '電池・充電',
    flammable:  '可燃性素材',
    painted:    '塗装・コーティング',
    smallparts: '小さな部品'
  };
  var labels = [];
  feats.forEach(function(f) {
    if (labelMap[f]) labels.push(labelMap[f]);
  });
  return labels;
}

function showCpscResult() {
  var wiz = state.cpscWiz;
  var content = document.getElementById('cpscResultContent');
  content.innerHTML = '';

  // 判定結果カード
  var card = document.createElement('div');
  card.className = 'cpsc-result-card';

  var det = cpscDetermine();

  var badge = document.createElement('div');
  badge.className = 'cpsc-result-badge';
  badge.textContent = det.badgeText;
  if (det.badgeColor) badge.style.background = det.badgeColor;
  card.appendChild(badge);

  var main = document.createElement('div');
  main.className = 'cpsc-result-main';
  main.textContent = det.mainText;
  if (det.mainColor) main.style.color = det.mainColor;
  card.appendChild(main);

  if (det.subText) {
    var sub = document.createElement('div');
    sub.className = 'cpsc-result-sub';
    sub.textContent = det.subText;
    if (det.subColor) sub.style.color = det.subColor;
    card.appendChild(sub);
  }

  // 規制リスト（該当・参考、いずれも断定しない）
  if (det.regs && det.regs.length > 0) {
    var regsDiv = document.createElement('div');
    regsDiv.className = 'cpsc-result-regs';
    var regsTitle = document.createElement('strong');
    regsTitle.textContent = '該当しそうな規制（参考・要確認）';
    regsDiv.appendChild(regsTitle);
    det.regs.forEach(function(s) {
      var line = document.createElement('div');
      line.textContent = '・' + s;
      regsDiv.appendChild(line);
    });
    card.appendChild(regsDiv);
  }

  // 参考規制（13歳以上のCHILDRENS_ONLY等。必須ではなく参考）
  if (det.refRegs && det.refRegs.length > 0) {
    var refDiv = document.createElement('div');
    refDiv.className = 'cpsc-result-regs';
    refDiv.style.background = '#F3F8FF';
    refDiv.style.color = '#37474F';
    var refTitle = document.createElement('strong');
    refTitle.style.color = '#1565C0';
    refTitle.textContent = det.refRegsTitle || '（参考）規制';
    refDiv.appendChild(refTitle);
    det.refRegs.forEach(function(s) {
      var line = document.createElement('div');
      line.textContent = '・' + s;
      refDiv.appendChild(line);
    });
    card.appendChild(refDiv);
  }

  // 選択した特徴（あれば表示）
  var featLabels = getSelectedFeatureLabels();
  if (featLabels.length > 0) {
    var featDiv = document.createElement('div');
    featDiv.className = 'cpsc-result-sub';
    featDiv.style.marginTop = '8px';
    featDiv.textContent = '選択した特徴: ' + featLabels.join(', ');
    card.appendChild(featDiv);
  }

  var noteDiv = document.createElement('div');
  noteDiv.className = 'cpsc-result-note';
  noteDiv.textContent = '必要な対応は対象年齢で変わります。子ども向け（特に寝巻き）は児童製品としてCPC＋試験。13歳以上で児童製品でない場合はCPC不要で、根拠を示せば「対象外（disclaim）」申告になりうる。最終確認はRegulatory Robot／CPSCで。';
  card.appendChild(noteDiv);
  content.appendChild(card);

  // Regulatory Robotボタン
  var robotBtn = document.createElement('button');
  robotBtn.className = 'btn btn-primary';
  robotBtn.style.marginTop = '8px';
  robotBtn.textContent = 'Regulatory Robot で最終確認する →';
  robotBtn.addEventListener('click', function() {
    var robotSection = document.getElementById('cpscRobotGuide');
    if (robotSection) {
      robotSection.style.display = '';
      robotSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  content.appendChild(robotBtn);

  // 分類結果に戻るリンク
  var backLink = document.createElement('button');
  backLink.className = 'link-btn';
  backLink.style.display   = 'block';
  backLink.style.marginTop = '10px';
  backLink.style.fontSize  = '11px';
  backLink.textContent = '← 分類結果に戻る';
  backLink.addEventListener('click', function() { showSection('sectionResult'); });
  content.appendChild(backLink);

  // 機能C: Regulatory Robotガイド（ボタン押下まで非表示）
  var guide = renderRobotGuide(wiz);
  guide.id = 'cpscRobotGuide';
  guide.style.display = 'none';
  content.appendChild(guide);

  showSection('sectionCpscResult');
}

/** 機能C: Regulatory Robotガイドを DOM 要素として生成して返す */
function renderRobotGuide(wiz) {
  var guide = document.createElement('div');
  guide.className = 'robot-guide';
  guide.style.marginTop = '14px';

  var guideTitle = document.createElement('div');
  guideTitle.className = 'robot-guide-title';
  guideTitle.textContent = 'Regulatory Robot で最終確認する';
  guide.appendChild(guideTitle);

  var linkLabel = document.createElement('div');
  linkLabel.className = 'robot-guide-subtitle';
  linkLabel.textContent = '公式サイト';
  guide.appendChild(linkLabel);

  var linkEl = document.createElement('a');
  linkEl.className = 'robot-link';
  linkEl.href = 'https://business.cpsc.gov/robot/';
  linkEl.target = '_blank';
  linkEl.rel = 'noopener';
  linkEl.textContent = 'https://business.cpsc.gov/robot/（英語サイト・日本語非対応）';
  guide.appendChild(linkEl);

  var entryLabel = document.createElement('div');
  entryLabel.className = 'robot-guide-subtitle';
  entryLabel.textContent = 'ご利用手順';
  guide.appendChild(entryLabel);

  var stepUl = document.createElement('ul');
  ['Step 1: 任意のタイトルを入力', 'Step 2: 利用規約に同意（Agree and Continue）'].forEach(function(t) {
    var li = document.createElement('li');
    li.textContent = t;
    stepUl.appendChild(li);
  });
  guide.appendChild(stepUl);

  var fillLabel = document.createElement('div');
  fillLabel.className = 'robot-guide-subtitle';
  fillLabel.textContent = 'この商品での回答ガイド';
  guide.appendChild(fillLabel);

  var fillUl = document.createElement('ul');
  var ageText      = (wiz.ageGroup === '0-12') ? '0〜12歳（児童製品）' : '13歳以上';
  var clothingText = (wiz.catKey === 'clothing') ? 'はい' : 'いいえ';
  var catText      = wiz.nameJa || ('第' + wiz.chapter + '類');
  var fillItems = [
    { label: '対象年齢',     value: ageText },
    { label: '衣類か',       value: clothingText },
    { label: 'カテゴリ',     value: catText },
    { label: 'その他の質問', value: '画面の案内に従って回答' }
  ];
  fillItems.forEach(function(item) {
    var li = document.createElement('li');
    li.textContent = item.label + ' = ';
    var strong = document.createElement('strong');
    strong.textContent = item.value;
    li.appendChild(strong);
    fillUl.appendChild(li);
  });
  guide.appendChild(fillUl);

  // 13歳以上向けのとき disclaim の補足を追加
  if (wiz.ageGroup === '13plus') {
    var disclaimHint = document.createElement('div');
    disclaimHint.className = 'robot-guide-finish';
    disclaimHint.textContent = '13歳以上向けで児童製品でない場合、Robotでも「not a children\'s product」と出れば、税関対応は適合証明ではなく「対象外（disclaim）」申告になり得ます（最終確認はCPSC）。';
    guide.appendChild(disclaimHint);
  }

  var finishDiv = document.createElement('div');
  finishDiv.className = 'robot-guide-finish';
  finishDiv.textContent = '仕上げ: 結果をPDF保存 → eFilingSupport@cpsc.gov に送って書面で確認';
  guide.appendChild(finishDiv);

  var disclaimerEl = document.createElement('div');
  disclaimerEl.className = 'disclaimer';
  disclaimerEl.textContent = 'このツールの判定は参考です。最終責任は輸出者にあります。';
  guide.appendChild(disclaimerEl);

  return guide;
}

// -------------------------------------------------------
// 確認ウィザード
// -------------------------------------------------------
var CONFIRM_BLOCKS = 4;

function goToConfirm() {
  if (!state.leafData) return;

  // 2026-09-16対応: 公式HTSは8桁までしか行を持たない項番が多数あり（例:
  // 9102.29.60系）、その場合は下2桁（統計品目番号）まで確定していないと
  // 米国向け通関申告に使える10桁のコードにならない。経路（ウィザード／検索／
  // 章ブラウズ／AI／手動入力／保存復元のどれか）を問わず、ここで機械的に
  // 10桁ちょうどであることを保証してから先へ進ませる（AI未検証ブロックとは別軸）。
  var cleanForLenCheck = normalizeHtsno(state.leafData.htsus || '');
  if (cleanForLenCheck.length !== 10) {
    var lenMsg = document.getElementById('resultMessage');
    var lenWarnText = cleanForLenCheck
      ? 'このコードは' + cleanForLenCheck.length + '桁までしかありません。公式HTSの統計注記を確認し、' +
        '10桁の統計品目番号まで「HTSUSコード（手動修正可）」欄に入力してから次へ進んでください。'
      : 'HTSUSコードが未確定です。検索・手動入力・章から探すのいずれかでコードを確定してから次へ進んでください。';
    if (lenMsg) {
      showMessage(lenMsg, 'error', lenWarnText);
    } else {
      alert(lenWarnText);
    }
    return;
  }

  // AIが返したコードが公式HTSデータに存在しないまま（未検証）の場合は先へ進ませない。
  // 4202.32.9550（実在しない）のような値を検証なしで通していた不具合の再発防止。
  if (state.aiCodeUnverified) {
    var resultMsg = document.getElementById('resultMessage');
    var warnText = 'AIが提示したHTSコードは公式HTSデータに存在しません。上の候補から実在するコードを選ぶか、手入力・検索でコードを確定してから次へ進んでください。';
    if (resultMsg) {
      showMessage(resultMsg, 'error', warnText);
    } else {
      alert(warnText);
    }
    return;
  }

  // 値を保存
  state.brand   = document.getElementById('inputBrand').value.trim();
  state.model   = document.getElementById('inputModel').value.trim();
  state.condition = document.getElementById('inputCondition').value;
  state.customTitle = document.getElementById('inputTitle').value.replace(/\s+/g, ' ').trim();
  state.country = document.getElementById('inputCountry').value.trim();
  state.qty     = document.getElementById('inputQty').value || 1;
  state.value   = document.getElementById('inputValue').value || '';
  state.currency = document.getElementById('inputCurrency').value || 'USD';

  if (!state.customTitle) {
    state.customTitle = generateTitle();
  }

  // Block 1 — コード
  document.getElementById('cf_htsus').value = stripDots(state.leafData.htsus || '');
  document.getElementById('cf_hs6').value   = stripDots(state.leafData.hs6 || '');
  document.getElementById('cf_desc').value  = state.leafData.desc || '';

  // Block 2 — 商品情報
  document.getElementById('cf_title').value   = state.customTitle;
  document.getElementById('cf_brand').value   = state.brand;
  document.getElementById('cf_model').value   = state.model;
  document.getElementById('cf_country').value = state.country;

  // Block 3 — 価格
  document.getElementById('cf_qty').value      = state.qty;
  document.getElementById('cf_value').value    = state.value;
  document.getElementById('cf_currency').value = state.currency;

  // Block 4 — 会社情報
  document.getElementById('cf_awb').value      = '';
  document.getElementById('cf_company').value  = state.company.name || '';
  document.getElementById('cf_nameTitle').value = state.company.nameTitle || '';
  document.getElementById('cf_email').value    = state.company.email || '';

  state.confirmBlock = 1;
  state.confirmDone = false;

  showConfirmBlock(1);
  showSection('sectionConfirm');
}

function showConfirmBlock(num) {
  for (var i = 1; i <= CONFIRM_BLOCKS; i++) {
    var el = document.getElementById('cblock' + i);
    if (el) el.style.display = (i === num) ? '' : 'none';
  }
  document.getElementById('confirmProgress').textContent =
    'Block ' + num + ' / ' + CONFIRM_BLOCKS + ' を確認中';
}

function confirmNext(blockNum) {
  if (blockNum < CONFIRM_BLOCKS) {
    state.confirmBlock = blockNum + 1;
    showConfirmBlock(blockNum + 1);
  }
}

function confirmPrev(blockNum) {
  if (blockNum > 1) {
    state.confirmBlock = blockNum - 1;
    showConfirmBlock(blockNum - 1);
  }
}

function confirmDone() {
  // 最新値を収集（確認画面で手修正された場合もドットなしに正規化）
  state.leafData.htsus = stripDots(document.getElementById('cf_htsus').value);
  state.leafData.hs6   = stripDots(document.getElementById('cf_hs6').value);
  state.leafData.desc  = document.getElementById('cf_desc').value;
  state.customTitle    = document.getElementById('cf_title').value.replace(/\s+/g, ' ').trim();
  state.brand          = document.getElementById('cf_brand').value;
  state.model          = document.getElementById('cf_model').value;
  state.country        = document.getElementById('cf_country').value;
  state.qty            = document.getElementById('cf_qty').value;
  state.value          = document.getElementById('cf_value').value;
  state.currency       = document.getElementById('cf_currency').value;
  var awb              = document.getElementById('cf_awb').value;
  state.company.name      = document.getElementById('cf_company').value;
  state.company.nameTitle = document.getElementById('cf_nameTitle').value;
  state.company.email     = document.getElementById('cf_email').value;

  // 確認画面（Block 3）で申告価格欄を「反映」時と違う値に手修正した場合は、
  // Basis行と実値がズレないよう反映済みフラグを落とす。
  if (state.dv && state.dv.applied) {
    var dvExpectedValue = (state.dv.declared !== null && state.dv.declared !== undefined)
      ? state.dv.declared.toFixed(2) : null;
    if (state.value !== dvExpectedValue || state.currency !== 'USD') {
      state.dv.applied = false;
    }
  }

  state.confirmDone = true;

  // 印刷データを準備（ドットなしを保証）
  var payload = {
    htsus:    stripDots(state.leafData.htsus),
    hs6:      stripDots(state.leafData.hs6),
    desc:     state.leafData.desc,
    duty:     state.leafData.duty || '',
    title:    state.customTitle,
    brand:    state.brand,
    model:    state.model,
    country:  state.country,
    qty:      state.qty,
    value:    state.value,
    currency: state.currency,
    awb:      awb,
    company:  state.company.name,
    nameTitle: state.company.nameTitle,
    email:    state.company.email,
    dv:       state.dv || null,
    generatedAt: new Date().toLocaleString('ja-JP')
  };

  chrome.storage.local.set({ _hsPrintPayload: JSON.stringify(payload) }, function() {
    showPrintPreview(payload);
  });
}

// -------------------------------------------------------
// 印刷プレビュー
// -------------------------------------------------------
function showPrintPreview(payload) {
  var table = document.getElementById('previewTable');
  renderWorksheet(table, payload);
  showSection('sectionPrint');
}

function renderWorksheet(tableEl, p) {
  tableEl.innerHTML = '';

  function row(labelText, valueText, labelClass, trClass) {
    var tr = document.createElement('tr');
    if (trClass) tr.className = trClass;

    var tdL = document.createElement('td');
    tdL.textContent = labelText;
    tdL.className = labelClass || 'ws-label';

    var tdV = document.createElement('td');
    tdV.textContent = valueText;
    tdV.className = 'ws-data';

    tr.appendChild(tdL);
    tr.appendChild(tdV);
    tableEl.appendChild(tr);
  }

  function titleRow(text) {
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 2;
    td.textContent = text;
    td.className = 'ws-title';
    tr.appendChild(td);
    tableEl.appendChild(tr);
  }

  function headerRow(text) {
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 2;
    td.textContent = text;
    td.className = 'ws-header';
    tr.appendChild(td);
    tableEl.appendChild(tr);
  }

  titleRow('HS Code Worksheet / 通関用HSコードワークシート');

  headerRow('HTS / HS Code');
  row('HTSUS Code (10-digit)', stripDots(p.htsus || ''), 'ws-label', 'ws-section-hts');
  row('HS Code (6-digit)',     stripDots(p.hs6   || ''), 'ws-label', 'ws-section-hts');
  row('Official Description', p.desc  || '', 'ws-label', 'ws-section-hts');
  row('Duty Rate (General)',   p.duty  || '', 'ws-label', 'ws-section-hts');

  headerRow('Product Information / 商品情報');
  row('Customs Title (English)',    p.title   || '', 'ws-label', 'ws-section-goods');
  row('Brand / Manufacturer',       p.brand   || '', 'ws-label', 'ws-section-goods');
  row('Model / Reference',          p.model   || '', 'ws-label', 'ws-section-goods');
  row('Country of Origin',          p.country || '', 'ws-label', 'ws-section-goods');

  headerRow('Value / 申告価格');
  row('Quantity',                   String(p.qty || 1), 'ws-label', 'ws-section-value');
  row('Declared Value',             p.value ? p.value + ' ' + (p.currency || 'USD') : '',
                                    'ws-label', 'ws-section-value');
  if (p.dv && p.dv.applied) {
    row('Basis', formatDeclaredValueNote(p.dv), 'ws-label', 'ws-section-value');
  }

  headerRow('Shipper Information / 輸出者情報');
  row('Company Name',   p.company   || '', 'ws-label', 'ws-section-company');
  row('Name and Title', p.nameTitle || '', 'ws-label', 'ws-section-company');
  row('E-mail',         p.email     || '', 'ws-label', 'ws-section-company');
  row('AWB Number',     p.awb       || '', 'ws-label', 'ws-section-company');

  // 免責
  var td = document.createElement('td');
  td.colSpan = 2;
  td.className = 'ws-disclaimer';
  td.textContent =
    '【免責】このワークシートのHSコードはガイドウィザードによる候補です。' +
    '最終的な分類・申告責任は輸出者にあります。不明な場合は通関士にご相談ください。' +
    ' | Generated: ' + (p.generatedAt || '');
  var disclaimerTr = document.createElement('tr');
  disclaimerTr.className = 'ws-disclaimer';
  disclaimerTr.appendChild(td);
  tableEl.appendChild(disclaimerTr);
}

// -------------------------------------------------------
// 永続化
// -------------------------------------------------------
function saveProgress() {
  var data = {
    leafKey:  state.leafKey,
    leafData: state.leafData,
    brand:    state.brand,
    model:    state.model,
    country:  state.country,
    qty:      state.qty,
    value:    state.value,
    currency: state.currency,
    dv:       state.dv || null,
    // AIコード未検証フラグも保存する。showResult() は aiCodeUnverified が true の
    // 間も呼ばれる（結果画面自体は表示するため）ので、保存漏れがあると復元後に
    // 未検証コードがそのまま検証済み扱いで先へ進めてしまう。
    aiCodeUnverified: state.aiCodeUnverified === true
  };
  chrome.storage.local.set({ _hsProgress: JSON.stringify(data) });
}

function restoreProgress() {
  chrome.storage.local.get(['_hsProgress', '_hsCompany'], function(stored) {
    if (stored._hsCompany) {
      try { state.company = JSON.parse(stored._hsCompany); } catch(e) {}
    }
    if (!stored._hsProgress) {
      alert('保存された作業が見つかりませんでした。');
      return;
    }
    try {
      var d = JSON.parse(stored._hsProgress);
      state.leafKey  = d.leafKey;
      state.leafData = d.leafData;
      state.brand    = d.brand;
      state.model    = d.model;
      state.country  = d.country;
      state.qty      = d.qty;
      state.value    = d.value;
      state.currency = d.currency;
      state.dv       = d.dv || null;
      state.currentCategory = null;

      // 保存時点で未検証フラグが立っていた場合のフォールバック（検索インデックスの
      // 読み込みに失敗した等、下の再検証が実施できない場合でも取りこぼさないため）。
      var savedUnverified = (d.aiCodeUnverified === true);

      // 復元しただけでは「保存前に検証済みだったか」は分からない（保存データ自体が
      // 古い形式でフラグを持たない場合や、search_index.json の内容が変わった場合も
      // あるため）。goToConfirm を素通りさせないよう、復元のたびに公式データへ
      // 再照合してから未検証フラグを確定する（AI経路の検証と同じ経路を通す）。
      ensureSearchIndex(function() { ensureStatSuffix(function() {
        var clean = state.leafData ? normalizeHtsno(state.leafData.htsus || '') : '';
        var vr = verifyHtsCode(clean);

        clearAiUnverified();

        if (vr.status === 'exact' || vr.status === 'parent8') {
          // 見つかった場合、htsusを正規化した桁数（parent8は10桁）で保証し、
          // desc/dutyが空なら公式データで補完する（AI由来で未確定のまま
          // 保存されていた場合の救済。既存の値は上書きしない）。
          if (state.leafData) {
            state.leafData.htsus = vr.code;
            if (!state.leafData.desc) state.leafData.desc = vr.desc || '';
            if (!state.leafData.duty) state.leafData.duty = vr.duty || '(情報なし)';
          }
        } else if (vr.status === 'short') {
          // 8桁までしか公式データが無い行など、桁不足のまま保存されていたコード。
          // 「未検証」（＝存在しないコード）扱いのUIは出さず、showResult()経由の
          // updateHtsStatSuffixDisplay()のラベル・注記表示とgoToConfirm()の
          // 10桁ガードに判定を委ねる。desc/dutyが空なら分かる範囲で補完する。
          if (state.leafData) {
            if (!state.leafData.desc && vr.desc) state.leafData.desc = vr.desc;
            if (!state.leafData.duty && vr.duty) state.leafData.duty = vr.duty;
          }
          // 2026-09-16レビュー指摘: 腕時計のWatch Worksheet表で「ムーブメント／
          // ケース素材が不明」または「組み合わせが表に無い」場合
          // （showResultFromAiWatch）は htsus を空文字で保存する。空文字は
          // 常に長さ0 → verifyHtsCode()は必ず'short'になり、上のgoToConfirm()の
          // 10桁ガードでは元々ブロックされ続けるが、保存時に立っていた
          // aiCodeUnverifiedフラグをここで無条件にfalseへ戻すと、復元直後の
          // 結果画面に「復元したコードの確認が必要です」の警告が出なくなる
          // （下のif (state.aiCodeUnverified)ブロックが素通りする）。
          // savedUnverifiedを見て再度trueに戻す。
          if (savedUnverified) {
            state.aiCodeUnverified = true;
          }
        } else if (clean || savedUnverified) {
          // 公式データに全く見つからない（'missing'）、または保存時点で既に
          // 未検証フラグが立っていた場合は、再度未検証として扱う（バイパス防止）。
          state.aiCodeUnverified = true;
        }

        if (state.leafData) {
          showResult();
          if (state.aiCodeUnverified) {
            var badge = document.getElementById('aiResultBadge');
            if (badge) {
              badge.innerHTML = '⚠ <strong>復元したコードの確認が必要です</strong>';
              badge.style.display = '';
              renderAiUnverifiedWarning(badge, clean);
            }
          }
        }
      }); });
    } catch(e) {
      alert('復元に失敗しました: ' + e.message);
    }
  });
}

// -------------------------------------------------------
// 設定（会社情報）
// -------------------------------------------------------
function loadSettings() {
  chrome.storage.local.get(['_hsCompany', '_hsOpenAiKey'], function(stored) {
    if (stored._hsCompany) {
      try {
        state.company = JSON.parse(stored._hsCompany);
        document.getElementById('companyName').value  = state.company.name || '';
        document.getElementById('nameAndTitle').value = state.company.nameTitle || '';
        document.getElementById('email').value        = state.company.email || '';
        var phoneEl = document.getElementById('companyPhone');
        if (phoneEl) phoneEl.value = state.company.phone || '';
      } catch(e) {}
    }
    var certifierNameEl = document.getElementById('certifierName');
    if (certifierNameEl) {
      // 保存済みのcertifierNameがあればそれを、なければName and Titleの氏名部分を初期値として流用（保存はしない）
      certifierNameEl.value = state.company.certifierName ||
        tscaSplitNameTitle(state.company.nameTitle).name || '';
    }
    var addressEl = document.getElementById('companyAddress');
    if (addressEl) addressEl.value = state.company.address || '';
    var certifierTitleEl = document.getElementById('certifierTitle');
    if (certifierTitleEl) {
      // 保存済みのcertifierTitleがあればそれを、なければName and Titleの肩書き部分を初期値として提示（保存はしない）
      certifierTitleEl.value = state.company.certifierTitle ||
        tscaSplitNameTitle(state.company.nameTitle).title || '';
    }
    if (stored._hsOpenAiKey) {
      state.openaiKey = stored._hsOpenAiKey;
      var el = document.getElementById('openaiKey');
      if (el) el.value = state.openaiKey;
    }
  });
}

function saveSettings(e) {
  e.preventDefault();
  state.company.name      = document.getElementById('companyName').value.trim();
  state.company.nameTitle = document.getElementById('nameAndTitle').value.trim();
  state.company.email     = document.getElementById('email').value.trim();
  var companyPhoneEl = document.getElementById('companyPhone');
  state.company.phone     = companyPhoneEl ? companyPhoneEl.value.trim() : (state.company.phone || '');
  var certifierNameEl = document.getElementById('certifierName');
  state.company.certifierName = certifierNameEl ? certifierNameEl.value.trim() : (state.company.certifierName || '');
  var addressEl = document.getElementById('companyAddress');
  state.company.address = addressEl ? addressEl.value.trim() : (state.company.address || '');
  var certifierTitleEl = document.getElementById('certifierTitle');
  state.company.certifierTitle = certifierTitleEl ? certifierTitleEl.value.trim() : (state.company.certifierTitle || '');
  var keyEl = document.getElementById('openaiKey');
  if (keyEl) state.openaiKey = keyEl.value.trim();
  var toSave = { _hsCompany: JSON.stringify(state.company) };
  if (state.openaiKey) toSave._hsOpenAiKey = state.openaiKey;
  chrome.storage.local.set(toSave, function() {
    var msg = document.getElementById('settingsMsg');
    showMessage(msg, 'success', '保存しました。');
    setTimeout(function() { showSection('sectionHome'); }, 800);
  });
}

// -------------------------------------------------------
// 初期化
// -------------------------------------------------------
window.addEventListener('load', function() {

  // 起動時ロード: flows.json + chapter_index.json のみ
  loadFlows(function() {
    buildCategoryList();
    loadSettings();
  });

  loadChapterIndex(null);
  loadCpscData();

  // ---- ホーム ----
  document.getElementById('openSettingsLink').addEventListener('click', function() {
    showSection('sectionSettings');
  });

  document.getElementById('searchBtn').addEventListener('click', function() {
    doSearch(document.getElementById('keywordInput').value);
  });

  document.getElementById('keywordInput').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') doSearch(this.value);
  });

  document.getElementById('restoreBtn').addEventListener('click', restoreProgress);

  document.getElementById('browseBtn').addEventListener('click', function() {
    showBrowse();
  });

  // ---- ブラウズ ----
  document.getElementById('backFromBrowse').addEventListener('click', function() {
    state.browseChapter = null;
    state.browseChapterData = null;
    showSection('sectionHome');
  });

  document.getElementById('backToChapterList').addEventListener('click', function() {
    document.getElementById('browseStepB').style.display = 'none';
    document.getElementById('browseStepA').style.display = '';
    document.getElementById('browseTitle').textContent = '章から探す';
  });

  document.getElementById('chapterFilterInput').addEventListener('input', function() {
    renderChapterList(this.value);
  });

  // ---- 設定 ----
  document.getElementById('settingsForm').addEventListener('submit', saveSettings);
  document.getElementById('backFromSettings').addEventListener('click', function() {
    showSection('sectionHome');
  });
  document.getElementById('cancelSettings').addEventListener('click', function() {
    showSection('sectionHome');
  });

  // ---- ウィザード ----
  document.getElementById('backFromWizard').addEventListener('click', function() {
    showSection('sectionHome');
  });

  // ---- 結果 ----
  document.getElementById('backFromResult').addEventListener('click', function() {
    if (state.currentCategory) {
      showSection('sectionWizard');
    } else if (state.browseChapter) {
      showSection('sectionBrowse');
    } else {
      showSection('sectionHome');
    }
  });

  document.getElementById('applyManualCode').addEventListener('click', applyManualCode);

  document.getElementById('genTitleBtn').addEventListener('click', function() {
    var t = generateTitle();
    document.getElementById('inputTitle').value = t;
  });

  document.getElementById('goToConfirmBtn').addEventListener('click', goToConfirm);

  // ---- 申告価格の計算（販売価格 − 送料） ----
  ['dvSalePrice', 'dvFreightJpy', 'dvPeakJpy', 'dvFuelJpy'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.addEventListener('input', function() { dvRecalc(); });
  });

  document.getElementById('dvRate').addEventListener('input', function() {
    if (!state.dv) state.dv = { applied: false };
    state.dv.rateSource = 'manual';
    state.dv.rateDate = '';
    var infoEl = document.getElementById('dvRateInfo');
    if (infoEl) {
      infoEl.textContent = '手入力のレートを使用します。';
      infoEl.style.color = '#666';
    }
    dvRecalc();
  });

  document.getElementById('dvFetchRate').addEventListener('click', function() {
    var btn = this;
    var infoEl = document.getElementById('dvRateInfo');
    var originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '取得中...';
    fetchEcbRateJpy(function(err, result) {
      btn.disabled = false;
      btn.textContent = originalLabel;
      if (err) {
        if (infoEl) {
          infoEl.textContent = err.message;
          infoEl.style.color = '#b71c1c';
        }
        return;
      }
      document.getElementById('dvRate').value = result.rate;
      if (!state.dv) state.dv = { applied: false };
      state.dv.rateSource = 'ECB';
      state.dv.rateDate = result.date;
      if (infoEl) {
        infoEl.textContent = '1 USD = ' + result.rate.toFixed(2) + ' 円（欧州中央銀行 参考レート ' +
          result.date + '）。土日祝は直前営業日のレートが表示されます。';
        infoEl.style.color = '#666';
      }
      dvRecalc();
    });
  });

  document.getElementById('dvApply').addEventListener('click', function() {
    if (!state.dv || state.dv.declared === null || state.dv.declared === undefined) return;
    if (document.getElementById('dvApply').disabled) return;
    document.getElementById('inputValue').value = state.dv.declared.toFixed(2);
    document.getElementById('inputCurrency').value = 'USD';
    state.value = document.getElementById('inputValue').value;
    state.currency = 'USD';
    state.dv.applied = true;
    var applyMsg = document.getElementById('dvApplyMsg');
    if (applyMsg) {
      applyMsg.textContent = '申告価格欄に反映しました（' + state.dv.declared.toFixed(2) + ' USD）。';
      applyMsg.style.color = '#1b5e20';
    }
  });

  document.getElementById('dvCopy').addEventListener('click', function() {
    dvCopyDeclaredValue();
  });

  // 申告価格欄を直接手で書き換えた場合は「反映済み」を解除する
  // （印刷のBasis行と実値がズレるのを防ぐため）。
  document.getElementById('inputValue').addEventListener('input', function() {
    if (state.dv && state.dv.applied) {
      state.dv.applied = false;
      var applyMsg = document.getElementById('dvApplyMsg');
      if (applyMsg) applyMsg.textContent = '';
    }
  });
  document.getElementById('inputCurrency').addEventListener('change', function() {
    if (state.dv && state.dv.applied) {
      state.dv.applied = false;
      var applyMsg = document.getElementById('dvApplyMsg');
      if (applyMsg) applyMsg.textContent = '';
    }
  });

  // ---- 確認ウィザード ----
  document.getElementById('backFromConfirm').addEventListener('click', function() {
    showSection('sectionResult');
  });

  document.querySelectorAll('.wiz-next-c').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var blockNum = parseInt(this.getAttribute('data-block'), 10);
      confirmNext(blockNum);
    });
  });

  document.querySelectorAll('.wiz-prev-c').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var blockNum = parseInt(this.getAttribute('data-block'), 10);
      confirmPrev(blockNum);
    });
  });

  document.getElementById('confirmDoneBtn').addEventListener('click', confirmDone);

  // ---- 印刷 ----
  document.getElementById('backFromPrint').addEventListener('click', function() {
    showSection('sectionConfirm');
  });

  document.getElementById('openPrintWindowBtn').addEventListener('click', function() {
    if (!state.confirmDone) {
      alert('印刷前にすべての確認ブロックを完了してください。');
      return;
    }
    chrome.tabs.create({ url: chrome.runtime.getURL('print.html') });
  });

  document.getElementById('startOverBtn').addEventListener('click', function() {
    state.leafKey = null;
    state.leafData = null;
    state.wizardHistory = [];
    state.currentCategory = null;
    state.browseChapter = null;
    clearAiUnverified();
    showSection('sectionHome');
  });

  // ---- コードの裏取り ----
  document.getElementById('verifyHtsBtn_result').addEventListener('click', openVerifyHts);
  document.getElementById('verifyCrossBtn_result').addEventListener('click', openVerifyCross);
  document.getElementById('verifyHtsBtn_confirm').addEventListener('click', openVerifyHts);
  document.getElementById('verifyCrossBtn_confirm').addEventListener('click', openVerifyCross);

  // ---- CPSC ウィザード/結果 ----
  document.getElementById('backFromCpscWiz').addEventListener('click', function() {
    showSection('sectionResult');
  });
  document.getElementById('backFromCpscResult').addEventListener('click', function() {
    if (state.cpscWiz) { showSection('sectionCpscWiz'); renderCpscWizBody(); }
    else { showSection('sectionResult'); }
  });

  // ---- AI解析 ----
  document.getElementById('aiAnalyzeBtn').addEventListener('click', startAiFlow);
  // v1.7.1: 「AIでTSCA書類を作成する」はまず様式選択画面（TSCA／CPSC Goods Not
  // Registered）を経由する。選択後の分岐はformChoice機能側で行い、TSCA様式が選ばれた
  // 場合は既存のrunTscaAiFromPageFlow()を無変更のまま呼ぶ。
  document.getElementById('tscaAiBtn').addEventListener('click', function() {
    openFormChoice('ai');
  });

  // ---- 発送画面・販売履歴からの商品選択（v1.9.0） ----
  document.getElementById('orderPickHomeBtn').addEventListener('click', showOrderPickSection);
  document.getElementById('orderPickRefreshBtn').addEventListener('click', loadOrderPickCandidates);
  document.getElementById('orderPickAnalyzeOpenedBtn').addEventListener('click', runOrderPickAnalyzeOpenedTab);
  document.getElementById('orderPickBackBtn').addEventListener('click', function() {
    showSection('sectionHome');
  });

  // 初期表示
  showSection('sectionHome');
});

// -------------------------------------------------------
// AI入力補助
// -------------------------------------------------------

function showAiBadge(show) {
  var el = document.getElementById('aiResultBadge');
  if (el) el.style.display = show ? '' : 'none';
}

function startAiFlow() {
  var msg = document.getElementById('aiAnalyzeMsg');
  var btn = document.getElementById('aiAnalyzeBtn');

  if (!state.openaiKey) {
    showMessage(msg, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    msg.style.display = '';
    return;
  }

  btn.disabled = true;
  showMessage(msg, 'info', '分析中…');
  msg.style.display = '';

  getPageInfo(function(pageInfo, errReason) {
    if (!pageInfo) {
      showMessage(msg, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品ページを開いてから試してください。');
      msg.style.display = '';
      btn.disabled = false;
      return;
    }
    startAiFlowWithPageInfo(pageInfo);
  });
}

/** startAiFlow()のgetPageInfo()成功後の処理を分離したもの（v1.9.0）。pageInfoの
 *  取得元がアクティブタブ（getPageInfo()）でも、発送画面・販売履歴からの経路で
 *  ユーザー自身が別タブで開いた商品ページ（同じくgetPageInfo()で読む。
 *  runOrderPickAnalyzeOpenedTab()参照）でも、以降のAI分析処理は完全に共通なので
 *  この関数にまとめている。
 *
 *  opts（省略可。省略時はホーム画面「AIでHSコードを分析する」からの経路＝
 *  従来のstartAiFlow()と完全に同じ挙動）:
 *    - msgEl: 進捗・エラーメッセージを表示する要素。省略時は #aiAnalyzeMsg。
 *    - btnEl: 失敗時にdisabledを解除するボタン要素。省略時は #aiAnalyzeBtn。
 *      成功時はここでは有効化しない（showResultFromAi()内のfinishAiFlow()が
 *      担当。従来どおり）。
 *    - onDone: callOpenAI()の成功・失敗いずれの終了時にも呼ばれるコールバック。
 *  2026-09-21レビュー対応: orderPickSection経由（当時のrunOrderPickAiFlow()。
 *  現在のrunOrderPickAnalyzeOpenedTab()）でcallOpenAI()が失敗した時、エラーが
 *  非表示のsectionHome内#aiAnalyzeMsgに書かれてしまい、orderPickSection側の
 *  表示・ボタンが固まる不具合を修正するためopts引数を追加した。opts自体を
 *  渡さない呼び出し（startAiFlow()）ではmsg/btnとも従来どおり#aiAnalyzeMsg・
 *  #aiAnalyzeBtnにフォールバックする。 */
function startAiFlowWithPageInfo(pageInfo, opts) {
  var useDefaults = !opts;
  opts = opts || {};
  var msg = opts.msgEl || (useDefaults ? document.getElementById('aiAnalyzeMsg') : null);
  var btn = opts.btnEl || (useDefaults ? document.getElementById('aiAnalyzeBtn') : null);

  callOpenAI(pageInfo, function(err, aiData) {
    if (err || !aiData) {
      if (btn) btn.disabled = false;
      if (msg) showMessage(msg, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー'));
      if (opts.onDone) opts.onDone();
      return;
    }
    if (msg) msg.style.display = 'none';
    // ボタンはここでは有効化しない。showResultFromAi() は、コードが公式データに
    // 無かった場合に公式候補からの再選定（2回目のAI呼び出し）を行うことがあり、
    // その一連の処理が終わるまで（内部の finishAiFlow()）無効のままにする。
    if (opts.onDone) opts.onDone();
    showResultFromAi(aiData, pageInfo);
  });
}

// -------------------------------------------------------
// 発送画面・販売履歴からの商品選択（v1.9.0）— 画面制御
// -------------------------------------------------------

/** ホームの「発送画面の注文から選ぶ」ボタンから呼ばれる。orderPickSectionを
 *  表示し、候補一覧を読み込む。 */
function showOrderPickSection() {
  showSection('orderPickSection');
  loadOrderPickCandidates();
}

/** アクティブタブから候補を取得し直して一覧を再描画する（初回表示・「更新」
 *  ボタン共通）。 */
function loadOrderPickCandidates() {
  var listEl = document.getElementById('orderPickList');
  var msgEl = document.getElementById('orderPickMsg');
  if (!listEl || !msgEl) return;

  listEl.innerHTML = '';
  showMessage(msgEl, 'info', '読み込み中…');

  getOrderCandidates(function(candidates, errReason) {
    if (!candidates) {
      showMessage(msgEl, 'error', errReason || '候補を取得できませんでした');
      return;
    }
    msgEl.style.display = 'none';
    renderOrderPickList(candidates);
  });
}

/** 候補一覧を描画する。2026-09-21設計変更（方針B）: 商品ページは拡張が自動で
 *  開かず、通常の <a target="_blank"> リンク（ユーザー自身のクリックによる
 *  通常のページ遷移）として表示する。eBay利用規約第3条
 *  「automated means to access our Services for any purpose」に触れる恐れの
 *  ある自動アクセス（chrome.tabs.createでの自動オープン等）を避けるため。
 *  タイトル等はサイトから拾った任意のテキストのため、innerHTMLは使わず
 *  createElement/textContentのみでDOMを組み立てる（HTMLインジェクション対策）。
 *  hrefに入れる商品番号は\d{9,15}であることをここでも検証する
 *  （parseItemIdFromHref()/parseItemIdsFromText()はこの形式でしか一致しないが、
 *  念のための二重チェック）。 */
function renderOrderPickList(candidates) {
  var listEl = document.getElementById('orderPickList');
  if (!listEl) return;
  listEl.innerHTML = '';

  candidates.forEach(function(c) {
    var row = document.createElement('div');
    row.className = 'order-pick-row';

    var info = document.createElement('div');
    info.className = 'order-pick-info';

    var titleEl = document.createElement('div');
    titleEl.className = 'order-pick-title';
    titleEl.textContent = c.title || '(タイトル不明)';

    var subEl = document.createElement('div');
    subEl.className = 'order-pick-sub';
    var priceText = (c.salePrice !== null && c.salePrice !== undefined) ? (c.salePrice.toFixed(2) + ' USD') : '';
    subEl.textContent = '(' + c.itemId + ')' + (priceText ? ' ・ ' + priceText : '');

    info.appendChild(titleEl);
    info.appendChild(subEl);

    var link = document.createElement('a');
    link.className = 'btn btn-ghost btn-xs order-pick-open-link';
    var validId = /^\d{9,15}$/.test(String(c.itemId || ''));
    if (validId) {
      link.href = 'https://www.ebay.com/itm/' + c.itemId;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '商品ページを開く';
      link.addEventListener('click', function() {
        state.orderPickSalePrice = (c.salePrice !== null && c.salePrice !== undefined) ? c.salePrice : null;
        showMessage(document.getElementById('orderPickMsg'), 'info',
          '商品ページを新しいタブで開きました。ページが表示されたら、そのタブを開いたまま下の「開いたページをAI分析」を押してください。');
      });
    } else {
      // 番号が想定外の形式だった場合はリンクにしない（安全側に倒す）。
      link.textContent = '(商品番号が不正です)';
    }

    row.appendChild(info);
    row.appendChild(link);
    listEl.appendChild(row);
  });
}

/** 「開いたページをAI分析」ボタン＋「更新」ボタンをまとめて有効/無効にする
 *  （読み取り中に二重クリックされるのを防ぐ）。一覧の各行は通常の<a>リンクなので
 *  対象に含めない（クリックしても新しいタブを開くだけで拡張の処理は伴わないため、
 *  連打されても害がない）。 */
function setOrderPickButtonsDisabled(disabled) {
  var analyzeBtn = document.getElementById('orderPickAnalyzeOpenedBtn');
  if (analyzeBtn) analyzeBtn.disabled = disabled;
  var refreshBtn = document.getElementById('orderPickRefreshBtn');
  if (refreshBtn) refreshBtn.disabled = disabled;
}

/** orderPickSectionの「開いたページをAI分析」ボタンから呼ばれる。
 *  2026-09-21設計変更（方針B）: eBayの商品ページを拡張が自動で開いて読みに行く
 *  方式（旧fetchItemPageInfo()。chrome.tabs.createで裏タブを自動オープンして
 *  いた）は、eBay利用規約第3条「automated means to access our Services for
 *  any purpose」に触れる恐れがあり、getFedexPageInfoFromUrl()のeBay自動アクセス
 *  禁止（v1.6.0からの絶対要件）とも矛盾するため全面的に廃止した。
 *  一覧の「商品ページを開く」リンク（renderOrderPickList()）はユーザー自身の
 *  クリックによる通常のページ遷移であり、拡張は一切関与しない。このボタンは、
 *  そうしてユーザーが別タブで開いた商品ページを、既存の「AIでHSコードを分析
 *  する」（startAiFlow）と全く同じ経路＝getPageInfo()（アクティブタブを読む
 *  だけ。chrome.tabs.createは使わない）で読み取り、startAiFlowWithPageInfo()に
 *  渡すだけである。読み取ったページがeBayの商品ページでなければ中止する。 */
function runOrderPickAnalyzeOpenedTab() {
  var msgEl = document.getElementById('orderPickMsg');
  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }

  setOrderPickButtonsDisabled(true);
  showMessage(msgEl, 'info', '開いているページを読み取り中…');

  getPageInfo(function(pageInfo, errReason) {
    if (!pageInfo) {
      setOrderPickButtonsDisabled(false);
      showMessage(msgEl, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品ページを開いてから試してください。');
      return;
    }

    var host = pageInfo.host || '';
    var url = pageInfo.url || '';
    if (host.indexOf('ebay.com') === -1 || url.indexOf('/itm/') === -1) {
      setOrderPickButtonsDisabled(false);
      showMessage(msgEl, 'error', '商品ページのタブを表示してから押してください');
      return;
    }

    // 「商品ページを開く」リンクをクリックした時に控えたsalePriceを消費する
    // （state.dv.salePriceが未設定の時だけセット。一度使ったらクリアし、
    // 別の商品を分析した時に古い値が誤って使われないようにする）。
    var salePrice = state.orderPickSalePrice;
    state.orderPickSalePrice = null;
    if (salePrice !== null && salePrice !== undefined) {
      if (!state.dv) state.dv = { applied: false };
      if (state.dv.salePrice === null || state.dv.salePrice === undefined || state.dv.salePrice === '') {
        state.dv.salePrice = salePrice;
      }
    }

    showMessage(msgEl, 'info', 'AI分析中…');
    startAiFlowWithPageInfo(pageInfo, {
      msgEl: msgEl,
      onDone: function() { setOrderPickButtonsDisabled(false); }
    });
  });
}

/** ページから商品情報（productName/brand/condition/description/category）を
 *  抽出する自己完結な関数。chrome.scripting.executeScriptの`func`はクロージャを
 *  持ち越せない（実行先で完全に独立した関数として評価される）ため、この関数は
 *  外部の変数・関数を一切参照していない。
 *  v1.9.0でgetPageInfo()の内側の無名関数から独立した名前付き関数として切り出した
 *  （挙動は変更していない）。使うのはgetPageInfo()のみ（＝常にアクティブタブに
 *  対して実行される）。2026-09-21設計変更（方針B）: 発送画面・販売履歴からの
 *  経路でも、ユーザー自身が別タブで開いた商品ページを「開いたページをAI分析」
 *  ボタン経由でこのgetPageInfo()＝この関数でそのまま読む（runOrderPick
 *  AnalyzeOpenedTab()参照）。裏タブを拡張が自動で開いて読む方式（旧
 *  fetchItemPageInfo()）は、eBay利用規約の自動アクセス禁止に触れる恐れがある
 *  ため廃止し、この関数を裏タブに対して実行することはなくなった。 */
function pageInfoExtractFunc() {
  var url = location.href;
  var host = location.hostname;

  function getText(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (el && el.textContent.trim()) return el.textContent.trim().substring(0, 400);
    }
    return '';
  }
  function getMeta(names) {
    for (var i = 0; i < names.length; i++) {
      var el = document.querySelector('meta[property="' + names[i] + '"],meta[name="' + names[i] + '"]');
      if (el && el.getAttribute('content')) return el.getAttribute('content');
    }
    return '';
  }

  // JSON-LD Product schema
  var jsonldProduct = null;
  var scripts = document.querySelectorAll('script[type="application/ld+json"]');
  for (var si = 0; si < scripts.length; si++) {
    try {
      var d = JSON.parse(scripts[si].textContent);
      var items = d['@graph'] ? d['@graph'] : (Array.isArray(d) ? d : [d]);
      for (var ii = 0; ii < items.length; ii++) {
        if (items[ii]['@type'] === 'Product') { jsonldProduct = items[ii]; break; }
      }
      if (jsonldProduct) break;
    } catch(e) {}
  }

  var productName = '';
  var brand = '';
  var condition = '';
  var description = '';
  var category = '';

  // --- サイト別抽出 ---
  // Mercari Japan
  if (host.includes('mercari.com')) {
    productName = getText(['h1[class*="name"]','h1[data-testid="name"]','h1','p[data-testid="product-name"]']);
    description = getText(['[data-testid="description"]','p[class*="description"]','[class*="ItemDescription"]']).substring(0,300);
    condition   = getText(['[data-testid="condition"]','[class*="condition"]','span[class*="status"]']);
    category    = getText(['[data-testid="breadcrumb"]','nav[aria-label="breadcrumb"]','.breadcrumb']).substring(0,100);
    brand       = getText(['[data-testid="brand"]','[class*="brand"]']);
  }
  // Yahoo Auctions Japan
  else if (host.includes('auctions.yahoo.co.jp') || host.includes('buyee.jp')) {
    productName = getText(['h1[class*="Product__title"]','.Product__title','h1']);
    description = getText(['.ProductExplanation__itemDescription','.ProductDetail__description','[class*="description"]']).substring(0,300);
    condition   = getText(['.ProductDetail__condition','[class*="condition"]']);
  }
  // Hard Off / Book Off
  else if (host.includes('hardoff.co.jp') || host.includes('bookoff.co.jp')) {
    productName = getText(['h1','.item-name','.product-name']);
    description = getText(['.item-detail','.product-detail','.description']).substring(0,300);
  }
  // eBay
  else if (host.includes('ebay.com')) {
    productName = getText(['h1#itemTitle','h1[itemprop="name"]','h1']);
    description = getText(['#viTabs_0_is','#itemDescriptionURL','[itemprop="description"]']).substring(0,300);
    brand       = getText(['[itemprop="brand"]','[data-testid="x-item-specifics"] [class*="brand"]']);
    condition   = getText(['#condText','[itemprop="itemCondition"]']);
  }

  // JSON-LDで補完
  if (jsonldProduct) {
    if (!productName) productName = jsonldProduct.name || '';
    if (!brand && jsonldProduct.brand) brand = typeof jsonldProduct.brand === 'string' ? jsonldProduct.brand : (jsonldProduct.brand.name || '');
    if (!description && jsonldProduct.description) description = String(jsonldProduct.description).substring(0,300);
    if (!condition && jsonldProduct.itemCondition) condition = String(jsonldProduct.itemCondition).replace(/https?:\/\/schema\.org\//,'').replace('Condition','');
  }

  // 汎用フォールバック
  if (!productName) productName = getText(['h1']) || getMeta(['og:title']) || document.title;
  if (!description) description = getMeta(['og:description','description']).substring(0,300);

  return {
    url: url,
    host: host,
    productName: productName,
    brand: brand,
    condition: condition,
    description: description,
    category: category
  };
}

function getPageInfo(cb) {
  chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
    if (!tabs || !tabs[0]) { cb(null, 'タブが見つかりません'); return; }
    var tab = tabs[0];
    if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      cb(null, '拡張機能や設定ページでは使えません。商品ページを開いてください'); return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageInfoExtractFunc
    }, function(results) {
      if (chrome.runtime.lastError) {
        cb(null, chrome.runtime.lastError.message); return;
      }
      if (results && results[0] && results[0].result) {
        cb(results[0].result, null);
      } else {
        cb(null, 'ページ情報を取得できませんでした');
      }
    });
  });
}

// -------------------------------------------------------
// 発送画面・販売履歴からの商品選択（v1.9.0）
// -------------------------------------------------------

/** extractOrderItemsFromDom()・parseItemIdFromHref()・parseItemIdsFromText()・
 *  parseUsdPrice()・dedupeCandidates()・findNearbyTitle()・findNearbyUsdPrice()と
 *  完全に同じロジックを複製した、対象タブへ注入するための自己完結な関数
 *  （chrome.scripting.executeScriptの`func`はクロージャを持ち越せないため、
 *  panel.js上部で定義したテスト用の関数をそのまま渡すことはできない。
 *  fedexPageExtractFunc()と同じ制約・同じ理由）。
 *  【保守メモ】panel.js上部の対応する関数を変更した場合はここも必ず同じ内容に
 *  更新すること。 */
function orderPickPageExtractFunc() {
  function parseItemIdFromHref(href) {
    if (typeof href !== 'string' || !href) return null;
    var m = /\/itm\/(\d{9,15})/.exec(href);
    return m ? m[1] : null;
  }

  function parseItemIdsFromText(text) {
    var found = [];
    if (typeof text !== 'string' || !text) return found;
    var reParen = /\((\d{12})\)/g;
    var reLabel = /Item ID[:：]?\s*(\d{12})/gi;
    var m;
    while ((m = reParen.exec(text)) !== null) {
      found.push({ itemId: m[1], index: m.index });
    }
    while ((m = reLabel.exec(text)) !== null) {
      found.push({ itemId: m[1], index: m.index });
    }
    found.sort(function(a, b) { return a.index - b.index; });
    return found;
  }

  function parseUsdPrice(text) {
    if (typeof text !== 'string' || !text) return null;
    var re = /(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*USD|\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/;
    var m = re.exec(text);
    if (!m) return null;
    var raw = m[1] || m[2];
    var num = parseFloat(String(raw).replace(/,/g, ''));
    return isNaN(num) ? null : num;
  }

  function dedupeCandidates(candidates) {
    var seen = {};
    var out = [];
    (candidates || []).forEach(function(c) {
      if (!c || !c.itemId) return;
      if (seen[c.itemId]) return;
      seen[c.itemId] = true;
      out.push(c);
    });
    return out;
  }

  function findNearbyTitle(startEl, maxDepth) {
    var el = startEl;
    var depth = maxDepth || 5;
    for (var i = 0; el && i < depth; i++) {
      var sib = el.previousElementSibling;
      while (sib) {
        var t = (sib.textContent || '').trim();
        if (t.length >= 8) return t.substring(0, 200);
        sib = sib.previousElementSibling;
      }
      var own = (el.textContent || '').trim()
        .replace(/\(\d{12}\)/g, '')
        .replace(/Item ID[:：]?\s*\d{12}/gi, '')
        .trim();
      if (own.length >= 8) return own.substring(0, 200);
      el = el.parentElement;
    }
    return '';
  }

  function findNearbyUsdPrice(startEl, maxDepth) {
    var el = startEl;
    var depth = maxDepth || 6;
    for (var i = 0; el && i < depth; i++) {
      var price = parseUsdPrice(el.textContent || '');
      if (price !== null) return price;
      el = el.parentElement;
    }
    return null;
  }

  var MAX_CANDIDATES = 50;
  var raw = [];

  var anchors = document.querySelectorAll('a[href*="/itm/"]');
  for (var i = 0; i < anchors.length; i++) {
    var a = anchors[i];
    var href = (a.getAttribute && a.getAttribute('href')) || a.href || '';
    var itemId = parseItemIdFromHref(href);
    if (!itemId) continue;
    raw.push({
      itemId: itemId,
      title: (a.textContent || '').trim().substring(0, 200),
      salePrice: findNearbyUsdPrice(a)
    });
  }

  if (document.createTreeWalker) {
    var root = document.body || document;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var node;
    while ((node = walker.nextNode())) {
      var ids = parseItemIdsFromText(node.nodeValue || '');
      if (!ids.length) continue;
      var el = node.parentElement || node.parentNode;
      for (var j = 0; j < ids.length; j++) {
        raw.push({
          itemId: ids[j].itemId,
          title: findNearbyTitle(el),
          salePrice: findNearbyUsdPrice(el)
        });
      }
    }
  }

  return dedupeCandidates(raw).slice(0, MAX_CANDIDATES).map(function(c) {
    return {
      itemId: c.itemId,
      title: c.title || '',
      salePrice: (c.salePrice === undefined) ? null : c.salePrice
    };
  });
}

/** アクティブタブ（CPaSS発送画面やeBay Seller Hub販売履歴を開いている想定）から
 *  商品候補（商品番号・タイトル・価格）を抽出する。ホスト名でのサイト判定は
 *  行わない（どのページでも候補が拾えれば動く。仕様どおり）。
 *  cb(candidates, errReason) — candidatesは失敗時null。 */
function getOrderCandidates(cb) {
  chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
    if (!tabs || !tabs[0]) { cb(null, 'タブが見つかりません'); return; }
    var tab = tabs[0];
    if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      cb(null, '拡張機能や設定ページでは使えません。発送画面や販売履歴のページを開いてください'); return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: orderPickPageExtractFunc
    }, function(results) {
      if (chrome.runtime.lastError) {
        cb(null, chrome.runtime.lastError.message); return;
      }
      var list = (results && results[0] && results[0].result) || [];
      if (!list.length) {
        cb(null, 'この画面に商品番号が見つかりません');
        return;
      }
      cb(list, null);
    });
  });
}

/** callOpenAI() と callOpenAIReselect() の両方で使う、商品情報の行リストを組み立てる
 *  共通処理（AI差し戻し再選定でも「同じ商品情報」を渡す必要があるため）。 */
function buildAiProductLines(pageInfo) {
  var lines = [
    'Product URL: ' + pageInfo.url,
    'Product name: ' + (pageInfo.productName || ''),
  ];
  if (pageInfo.brand)       lines.push('Brand: ' + pageInfo.brand);
  if (pageInfo.condition)   lines.push('Condition: ' + pageInfo.condition);
  if (pageInfo.category)    lines.push('Category on site: ' + pageInfo.category);
  if (pageInfo.description) lines.push('Description: ' + pageInfo.description);
  return lines;
}

function callOpenAI(pageInfo, cb) {
  var userContent = buildAiProductLines(pageInfo).join('\n');

  var systemPrompt = [
    'You are a US customs (HTSUS) classification expert for Japanese secondhand goods exported to the US.',
    'Given product information, return ONLY a JSON object with these exact fields:',
    '  "htsus": 10-digit HTSUS number, digits only, no dots (e.g. "9503000090")',
    'HTSUS rule for heading 9503.00.00 (toys, dolls, figures, plush, models, puzzles, trading cards): the 10-digit statistical suffix is decided by target age and product nature, not by material or how soft/cute the item looks. The DEFAULT for this heading is "For Ages 15+" -> "9503000090" (Other — not a children\'s product). Character / anime / manga / game merchandise of ANY kind — figures, plush and stuffed toys, dolls, model kits, keychains, Pokemon Center / Sanrio / official character goods, etc. — is a collectible for adults regardless of who might actually play with it, and MUST get "For Ages 15+" and "9503000090" even when the item is new/sealed/unopened. Trading cards and card games also use "For Ages 13+" -> "9503000090". Use "9503000071"/"9503000073" (or "9503000011"/"9503000013" for inflatable/rubber balls) ONLY for products unmistakably made for young children (infant/baby toys, ride-on toys, bath toys, preschool building blocks) — in that case the title MUST carry the explicit target age (e.g. "For Ages 3+"). Never classify a plush or figure as a children\'s toy merely because it is soft or cute. Never return .0071/.0073 together with a 13+/15+ title.',
    '  "hs6": first 6 digits of htsus (e.g. "950300")',
    '  "description": official English HTS category description (e.g. "Toys representing animals or non-human creatures")',
    '  "brand": brand name extracted from product info, or "Generic" if unknown',
    '  "model": model number or product/character name',
    '  "title": customs declaration title in plain English, max 40 chars, no marketing language, no Japanese characters. Format: <Condition> <Brand> <Character/Model> <Item Type> <Age> (the angle brackets are just labels, never print them). <Brand> is optional — include the real brand name when known; when the brand is unknown or the item is unbranded, OMIT that word/segment entirely and do NOT write any placeholder in its place (never write "Unbranded", "No Brand", "Generic", "[Brand]", or empty brackets []). Start the title with the condition word "Used" or "New" as the very first word: use "Used" if the source indicates a secondhand item (中古, used, pre-owned, 目立った傷や汚れなし, etc.); use "New" ONLY if the source clearly states the item is new/unused/unopened (新品, 未使用, 未開封, etc.); if the condition cannot be determined, use "Used" (items handled by this tool come from Japanese secondhand marketplaces). Always include brand name and character or model name when available. Append age requirement at the end when applicable: use "For Ages 15+" for ANY character/anime/manga/game merchandise of any kind — figures, plush and stuffed toys, dolls, model kits, keychains, Pokemon Center / Sanrio / official character goods, etc. — these are adult collectibles regardless of who might actually play with them, and get "For Ages 15+" even when new/sealed/unopened; use "For Ages 13+" for trading cards and card games; use "For Ages X+" ONLY for products unmistakably made for young children (infant/baby toys, ride-on toys, bath toys, preschool building blocks) with the real target age (e.g. "For Ages 3+"). IGNORE any age label that appears elsewhere in the source information (e.g. another seller\'s listing showing "4+", "対象年齢6歳以上", etc.) — such labels MUST NOT be copied into the title; only use the age rules above. Never label a plush or figure as a children\'s toy merely because it is soft or cute. Omit age if the product is not a toy or collectible. Example: "Used Gundam RX-78-2 Figure For Ages 15+"',
    '  "country": country of origin — default "Japan" for secondhand Japanese marketplace items unless clearly otherwise',
    '  "isWristwatch": true or false. true if the product is a wrist watch or pocket watch (HTSUS heading 9101 or 9102), false for everything else. Always include this field.',
    '  "watchMovement": ONLY when isWristwatch is true: one of exactly "quartz" (battery/quartz movement), "mechanical" (hand-wound or automatic mechanical movement), or "unknown" if you cannot tell from the source information. Omit this field (or use "unknown") when isWristwatch is false.',
    '  "watchCaseWhollyPreciousMetal": ONLY when isWristwatch is true: true if the watch case is wholly made of precious metal (solid gold, silver, or platinum), false if the case is base/stainless metal or merely gold/silver-plated or clad (plating/cladding is NOT "wholly of precious metal"), or "unknown" if you cannot tell. Omit this field (or use "unknown") when isWristwatch is false.',
    '  "reason": one sentence in Japanese explaining why you chose this HTSUS code',
    'Return ONLY the JSON object. No markdown, no explanation outside the JSON.'
  ].join('\n');

  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.openaiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      max_completion_tokens: 400
    })
  })
  .then(function(r) {
    if (!r.ok) {
      return r.json().then(function(errBody) {
        throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status));
      });
    }
    return r.json();
  })
  .then(function(data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    // JSON部分だけ抽出（余計なテキストを除去）
    var match = content.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AIの応答にJSONが含まれていませんでした');
    try {
      cb(null, JSON.parse(match[0]));
    } catch(e) {
      throw new Error('JSONの解析に失敗しました: ' + e.message);
    }
  })
  .catch(function(e) {
    cb(e, null);
  });
}

/** callOpenAI() が返したHTSUSコードが公式HTSデータ（state.searchMap）に存在しない
 *  場合の「差し戻し／再選定」呼び出し。最初のAI応答（aiClean）が誤りだったことを
 *  伝えた上で、実在が確認済みの候補コード一覧（collectHtsCandidates()の結果、最大60件）
 *  の中から必ず1つだけ選ばせる。呼び出し元（showResultFromAi）が、返ってきたコードを
 *  candidates に厳密照合して初めて確定する（ここでは選ばせるだけで検証はしない）。
 *  エンドポイント・モデル・ヘッダー・JSON抽出方法は callOpenAI() と同じパターン。 */
function callOpenAIReselect(pageInfo, aiClean, candidates, cb) {
  var lines = buildAiProductLines(pageInfo);
  lines.push('');
  lines.push('Your previously proposed HTSUS code ' + stripDots(aiClean) + ' does not exist in the official 2026 HTSUS.');
  lines.push('Here is a list of official candidate HTSUS codes near your original guess (one per line, format: code — official description — duty):');
  // 2026-09-16対応: 候補の中には「8桁までしか公式データに行が無い」項番
  // （例: 9102.29.60系。10桁の統計品目番号はJSONに無く、各類の統計注記
  // にのみ定義されている）がそのまま含まれる。8桁のまま採用すると米国向け
  // 通関申告に使えないため、8桁候補には統計注記テーブル（分かる範囲）を
  // 添えて、AIに必ず10桁へ完成させて答えさせる。
  candidates.forEach(function(c) {
    var line = stripDots(c.code) + ' — ' + (c.desc || '(no description)') + ' — ' + (c.duty || '(no duty listed)');
    if (c.code.length === 8) {
      var stat = state.statSuffixMap ? state.statSuffixMap[dotCode(c.code)] : null;
      if (stat && stat.length) {
        var sufList = stat.map(function(s) { return s.suffix + '=' + s.desc; }).join(', ');
        line += ' [8-DIGIT SUBHEADING ONLY — you MUST append one of these 2-digit statistical suffixes: ' + sufList + ']';
      } else {
        line += ' [8-DIGIT SUBHEADING ONLY — no statistical suffix table available here; append the correct ' +
          '2-digit statistical suffix per that chapter\'s official Statistical Notes, or "00" only if this ' +
          'subheading truly has no further statistical breakout]';
      }
    }
    lines.push(line);
  });

  var userContent = lines.join('\n');

  var systemPrompt = [
    'You are a US customs (HTSUS) classification expert for Japanese secondhand goods exported to the US.',
    'You previously proposed HTSUS ' + stripDots(aiClean) + ' for this product, but that number does not exist in the official 2026 HTSUS.',
    'You are given a list of official candidate HTSUS codes (each line: code — official description — duty) that are close to your original guess.',
    'Some candidates are marked "8-DIGIT SUBHEADING ONLY": the official HTS subheading itself only has 8 digits ' +
      'in our data (no 10-digit statistical reporting number is listed), but a full 10-digit code is still ' +
      'required for a US customs declaration. For those, you MUST turn the 8-digit code into a full 10-digit ' +
      'code by appending a 2-digit statistical suffix: choose it from the bracketed suffix list when one is ' +
      'given (based on what is actually being shipped, e.g. movement / case / strap / battery), otherwise use ' +
      'the correct 2-digit statistical suffix from that chapter\'s official Statistical Notes, or "00" only if ' +
      'that subheading genuinely has no statistical breakout.',
    'HTSUS rule for heading 9503.00.00 (toys, dolls, figures, plush, models, puzzles, trading cards): the ' +
      '10-digit statistical suffix is decided by target age and product nature, not by material or how ' +
      'soft/cute the item looks. The DEFAULT for this heading is "For Ages 15+" — prefer the candidate ' +
      '"9503000090" (Other — not a children\'s product) when it appears in the candidate list above. ' +
      'Character / anime / manga / game merchandise of ANY kind — figures, plush and stuffed toys, dolls, ' +
      'model kits, keychains, Pokemon Center / Sanrio / official character goods, etc. — is a collectible for ' +
      'adults regardless of who might actually play with it, and MUST be treated as "For Ages 15+" even when ' +
      'the item is new/sealed/unopened. Trading cards and card games use "For Ages 13+", also mapping to ' +
      '"9503000090". Only choose "9503000071"/"9503000073" (or "9503000011"/"9503000013" for inflatable/rubber ' +
      'balls) for products unmistakably made for young children (infant/baby toys, ride-on toys, bath toys, ' +
      'preschool building blocks) with an explicit target age of 12 or under. Never treat a plush or figure as ' +
      'a children\'s toy merely because it is soft or cute.',
    'Choose EXACTLY ONE candidate that best matches the product. Do not invent a new 8-digit subheading and do ' +
      'not modify any digit of the 8-digit part of a listed code.',
    'Return ONLY a JSON object with exactly these fields:',
    '  "htsus": digits only, no dots — MUST be exactly 10 digits. If the chosen candidate was already 10 digits, ' +
      'copy it exactly. If it was an 8-DIGIT SUBHEADING ONLY candidate, copy its 8 digits exactly and append the ' +
      '2-digit statistical suffix you chose.',
    '  "reason": one sentence in Japanese explaining why you chose this code (mention the suffix if you added one)',
    'If none of the listed candidates fit the product at all, return {"htsus": "", "reason": "<one sentence in Japanese explaining why none fit>"} instead.',
    'Return ONLY the JSON object. No markdown, no explanation outside the JSON.'
  ].join('\n');

  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.openaiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      max_completion_tokens: 300
    })
  })
  .then(function(r) {
    if (!r.ok) {
      return r.json().then(function(errBody) {
        throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status));
      });
    }
    return r.json();
  })
  .then(function(data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    // JSON部分だけ抽出（余計なテキストを除去）
    var match = content.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AIの応答にJSONが含まれていませんでした');
    var parsed;
    try {
      parsed = JSON.parse(match[0]);
    } catch(e) {
      throw new Error('JSONの解析に失敗しました: ' + e.message);
    }
    return parsed;
  })
  .then(function(parsed) {
    // cb は try の外で1回だけ呼ぶ（cb内部の例外を .catch が拾って cb を二重に呼ばないようにする）
    cb(null, parsed);
  }, function(e) {
    cb(e, null);
  });
}

function showResultFromAi(aiData, pageInfo) {
  // 実例バグ: AIが返した「4202.32.9550」は実在しないコード（正しい葉は
  // 4202.32.20.00）だったが、公式HTSデータ（search_index.json）と突き合わせず
  // そのまま表示していた。ここで normalizeHtsno() → ensureSearchIndex() →
  // verifyHtsCode() で必ず検証する。手動入力の applyManualCode() と同じ検証。
  var clean = normalizeHtsno(aiData.htsus || '');

  var aiBtn = document.getElementById('aiAnalyzeBtn');
  var aiMsg = document.getElementById('aiAnalyzeMsg');
  // 「次へ」ボタンを無効化したまま次に進む一連の処理（見つかった場合はすぐ、
  // 見つからない場合は差し戻し再選定のAI呼び出しを挟んで）が終わるたびに必ず呼ぶ。
  function finishAiFlow() {
    if (aiMsg) aiMsg.style.display = 'none';
    if (aiBtn) aiBtn.disabled = false;
  }

  // 2026-09-16追加: 腕時計（HTSUS見出し9101/9102の「腕時計」小見出し）は公式USITCの
  // 行単位テーブルではなく Watch Worksheetの固定表（WATCH_WORKSHEET_HTS /
  // watchWorksheetCode()）で判定する（プロダクトオーナー決定・do not argue）。
  // 該当する場合は以下の通常のverifyHtsCode()照合・差し戻し再選定
  // （callOpenAIReselect）には進ませない。
  // 2026-09-16レビュー指摘: isWristwatchが明示されていない場合のフォールバックは
  // 「腕時計」の小見出しだけに限定する。9101/9102は6桁レベルで
  // .11/.19/.21/.29=腕時計、.91/.99=懐中時計・その他の時計（腕時計ではない）に
  // 分かれるため、見出し4桁（9101/9102）だけで判定すると懐中時計まで誤って
  // Watch Worksheet表に乗せてしまう。懐中時計・その他は従来どおりv1.7.14の
  // 通常経路（verifyHtsCode照合・差し戻し再選定）を通す。
  var WRISTWATCH_FALLBACK_SUBHEADINGS = [
    '910111', '910119', '910121', '910129', // 9101（貴金属ケース）の腕時計
    '910211', '910212', '910219', '910221', '910229' // 9102（それ以外）の腕時計
  ];
  var isWristwatch = (aiData.isWristwatch === true) ||
    (WRISTWATCH_FALLBACK_SUBHEADINGS.indexOf(clean.substring(0, 6)) !== -1);

  if (isWristwatch) {
    ensureSearchIndex(function() { ensureStatSuffix(function() {
      showResultFromAiWatch(aiData);
      finishAiFlow();
    }); });
    return;
  }

  // 2026-09-17追加: コレクター年齢ガード（applyCollectorAgeGuard、v1.7.16）。
  // AIが13+/15+のタイトル（フィギュア・収集品・トレーディングカード等）と矛盾する
  // 子供向けコード（.0071/.0073、膨張式ボールは.0011/.0013）を返した場合、
  // ここで9503.00.00.90（Other＝子供向け製品ではない）へ機械的に補正してから
  // 下のverifyHtsCode()に通す（補正後のコードも通常どおり実在確認する）。
  // 腕時計経路（isWristwatch）は上で既にreturn済みのためここを通らず無関係。
  var ageGuard = applyCollectorAgeGuard(clean, aiData.title || '');
  var ageGuardNote = buildAgeGuardNote(ageGuard);
  if (ageGuard.adjusted) {
    clean = ageGuard.code;
  }

  ensureSearchIndex(function() { ensureStatSuffix(function() {
    var vr = verifyHtsCode(clean);

    // verifyHtsCode() は10桁未満のコードを常に'short'として返すため、'exact'は
    // ここでは常に10桁ちょうどの完全一致を意味する（clean.length===10チェックは
    // AI経路で10桁未満を最終確定させてはならないという要件を防御的に明示するため）。
    if (vr.status === 'exact' && clean.length === 10) {
      // 公式データで見つかった場合は、公式の説明文・税率をそのまま採用する
      // （AIの説明文より優先。税率はAI応答に元々含まれておらず常に空だったため
      // 「税率（参考）」が常に「(情報なし)」になっていた不具合もここで解消する）。
      applyVerifiedAiResult(aiData, vr.code, vr.desc, vr.duty, ageGuardNote);
      finishAiFlow();
      return;
    }

    if (vr.status === 'parent8') {
      // 公式データは8桁までしか行が無いが、その延長として正当な10桁コード
      // （下2桁は各類の統計注記で決まる。search_index.jsonには元々載っていない）。
      // 8桁へ差し戻さず、AIが返した10桁をそのまま受理する。suffixOk===false/null
      // の場合の赤警告／グレー注記は updateHtsStatSuffixDisplay() が表示する。
      var reasonLine = '公式表はこの行を8桁までしか持たず、下2桁は第' +
        vr.parent.substring(0, 2) + '類の統計注記で決まります。';
      if (ageGuardNote) reasonLine += ageGuardNote;
      applyVerifiedAiResult(aiData, vr.code, vr.desc, vr.duty, reasonLine);
      finishAiFlow();
      return;
    }

    // ここに来るのは 'short'（AIが10桁未満のコードを返した）または 'missing'
    // （8桁の行としても公式データに存在しない）場合。公式候補
    // （collectHtsCandidates()）の中からAIに選び直させる（差し戻し／再選定）。
    // 候補が無い、またはAPIキー未設定なら再選定を試みず、従来どおり即座に
    // 「未検証」表示にフォールバックする。
    var candidates = collectHtsCandidates(clean);
    var offered = candidates.slice(0, 60); // AIに渡す候補は最大60件（表示は別途25件に絞る）

    if (offered.length > 0 && state.openaiKey) {
      if (aiMsg) showMessage(aiMsg, 'info', 'AIが提示したコードは公式データに無いため、公式候補から再選定中…');
      callOpenAIReselect(pageInfo, clean, offered, function(err, reselectData) {
        var reselectedRaw = (!err && reselectData && reselectData.htsus)
          ? normalizeHtsno(reselectData.htsus) : '';

        // 厳密検証: candidates（offered）に提示していない値は一切信用しない。
        // - 10桁ぴったりで、候補（8桁 or 10桁）のいずれかと完全一致 → そのまま採用。
        // - 10桁で、先頭8桁が「8桁のみの候補」と一致 → AIが統計品目番号（下2桁）を
        //   正しく付与したケースとして採用（8桁候補そのものへの差し戻しはしない）。
        // - それ以外（10桁でない、候補に無い）→ 一致なし＝未検証へフォールバック。
        var matched = null;
        var matchedIsParent8 = false;
        if (reselectedRaw.length === 10) {
          for (var i = 0; i < offered.length; i++) {
            if (offered[i].code === reselectedRaw) { matched = offered[i]; break; }
          }
          if (!matched) {
            var head8 = reselectedRaw.substring(0, 8);
            for (var j = 0; j < offered.length; j++) {
              if (offered[j].code.length === 8 && offered[j].code === head8) {
                matched = { code: reselectedRaw, desc: offered[j].desc, duty: offered[j].duty };
                matchedIsParent8 = true;
                break;
              }
            }
          }
        }

        if (matched) {
          // 2026-09-17追加（レビュー指摘・仕様必須）: 差し戻し再選定でも収集品年齢
          // ガード（applyCollectorAgeGuard）を適用する。実例: AIが最初に短い／
          // 存在しないコード（例:"95030000"）を返した場合はガードが素通り
          // （下2桁が無いため）だが、再選定で公式候補の中から9503.00.00.73等の
          // 子供向けコードを選び直すことがある。ここで確定させる前にもう一度
          // ガードを通し、タイトルが"For Ages 13+/15+"なら9503.00.00.90へ補正する。
          var reselectAgeGuard = applyCollectorAgeGuard(matched.code, aiData.title || '');
          if (reselectAgeGuard.adjusted) {
            var vrAge = verifyHtsCode(reselectAgeGuard.code);
            matched = {
              code: reselectAgeGuard.code,
              desc: (vrAge.status === 'exact' || vrAge.status === 'parent8') ? vrAge.desc : matched.desc,
              duty: (vrAge.status === 'exact' || vrAge.status === 'parent8') ? vrAge.duty : matched.duty
            };
            // 補正後は9503.00.00.90（公式データにexactで存在）になるため、
            // 8桁延長（parent8）の統計注記の特別扱いはもう不要。
            matchedIsParent8 = false;
          }

          var reselectReason = '🔁 最初に提示された ' + stripDots(clean) +
            ' は公式HTSデータに存在しなかったため、公式候補の中からAIが再選定しました: ' +
            (reselectData.reason || '');
          if (reselectAgeGuard.adjusted) {
            reselectReason += buildAgeGuardNote(reselectAgeGuard);
          }
          if (matchedIsParent8) {
            // AIが8桁候補に下2桁（統計品目番号）を付与して10桁化した回答。
            // verifyHtsCode() で改めて判定し（desc/duty/suffixOkの表示に使う）、
            // 8桁のままの候補descへ差し戻さない。
            var vr2 = verifyHtsCode(matched.code);
            reselectReason += '（公式表はこの行を8桁までしか持たず、下2桁は第' +
              matched.code.substring(0, 2) + '類の統計注記で決まります）';
            applyVerifiedAiResult(aiData, matched.code,
              (vr2.status === 'parent8' ? vr2.desc : matched.desc),
              (vr2.status === 'parent8' ? vr2.duty : matched.duty),
              reselectReason);
          } else {
            applyVerifiedAiResult(aiData, matched.code, matched.desc, matched.duty, reselectReason);
          }
        } else {
          // 再選定に失敗／応答なし／候補外・10桁未満のコードが返った場合は、従来どおり
          // 未検証扱い（赤い警告＋クリック可能な候補一覧）にフォールバックする。
          applyUnverifiedAiResult(aiData, clean);
        }
        finishAiFlow();
      });
      return;
    }

    applyUnverifiedAiResult(aiData, clean);
    finishAiFlow();
  }); });
}

/** showResultFromAi() が腕時計（見出し9101/9102）と判定した場合に呼ぶ
 *  （2026-09-16追加）。公式USITCの行単位テーブルではなく Watch Worksheet 固定表
 *  （WATCH_WORKSHEET_HTS / watchWorksheetCode()）で判定する（プロダクトオーナー
 *  決定）。ムーブメント・ケース素材の両方が判明しており、かつその組み合わせが
 *  表にある場合のみ表のコードで確定表示する（通常の検証済み経路
 *  applyVerifiedAiResult() を使う）。以下のいずれかの場合はAIに推測させず、
 *  3つの表コードを選択式候補として提示して state.aiCodeUnverified=true で
 *  ブロックする（差し戻し再選定 callOpenAIReselect はここでは一切呼ばない）:
 *   (a) ムーブメントまたはケース素材が "unknown"
 *   (b) 両方判明しているが、その組み合わせがWatch Worksheetの表に無い
 *       （2026-09-16レビュー指摘: クオーツ＋貴金属ケースはWatchセクションの
 *       getHtsCandidates()も候補なし=[]を返す組み合わせであり、
 *       watchWorksheetCode()はnullを返す。推測で埋めない）
 *  呼び出し元で ensureSearchIndex()/ensureStatSuffix() 済みであること。 */
function showResultFromAiWatch(aiData) {
  var movement = aiData.watchMovement;
  var preciousRaw = aiData.watchCaseWhollyPreciousMetal;
  var movementKnown = (movement === 'quartz' || movement === 'mechanical');
  var preciousKnown = (preciousRaw === true || preciousRaw === false);
  var code = (movementKnown && preciousKnown) ? watchWorksheetCode(movement, preciousRaw) : null;

  if (code) {
    var vr = verifyHtsCode(code);
    var desc = (vr.status === 'exact' || vr.status === 'parent8') ? vr.desc : (aiData.description || '');
    var duty = (vr.status === 'exact' || vr.status === 'parent8') ? vr.duty : '(情報なし)';
    var reason = '⌚ 腕時計は Watch Worksheet と同じ判定表で決定しました（ムーブメント: ' +
      (movement === 'quartz' ? 'クオーツ' : '機械式') + '、ケース: ' +
      (preciousRaw ? '貴金属' : '非貴金属') + '）';
    applyVerifiedAiResult(aiData, code, desc, duty, reason);
    return;
  }

  // (a) ムーブメント・ケース素材のいずれかが不明、または (b) 両方判明しているが
  // 表に無い組み合わせ（例: クオーツ＋貴金属ケース） → AIに推測させず、
  // Watch Worksheetの3つの表コードから人間に選ばせる。
  // 2026-09-16レビュー指摘: state.leafData.htsus にAIの生の推測コードを
  // 入れない（空文字にする）。restoreProgress() は保存されたhtsusを
  // verifyHtsCode()で再検証するため、AIの推測がたまたま実在コードだった場合に
  // aiCodeUnverifiedブロックが誤って解除されてしまう事故を防ぐ。空文字なら
  // verifyHtsCode()は必ず status:'short'（0桁・未確定）になり、goToConfirm()の
  // 10桁ガードでも別途ブロックされる。
  var missingCombo = (movementKnown && preciousKnown); // (b): 組み合わせ自体は判明も表に無い
  state.leafData = {
    htsus: '',
    hs6:   '',
    desc:  aiData.description || '',
    duty:  ''
  };
  state.aiCodeUnverified = true;
  applyAiCommonFields(aiData);

  showResult();
  document.getElementById('inputTitle').value = sanitizeBrandPlaceholder(aiData.title || '');
  renderAiResultBadge(aiData, null, null);
  renderWatchWorksheetUnverifiedWarning(document.getElementById('aiResultBadge'), missingCombo);
}

/** showResultFromAiWatch() が腕時計のムーブメント/ケース素材を判定できなかった、
 *  または判明した組み合わせがWatch Worksheetの表に無かった時に呼ぶ。
 *  renderAiUnverifiedWarning()の腕時計専用版：候補は collectHtsCandidates()
 *  （公式search_index由来）ではなく、WATCH_WORKSHEET_HTS の3件固定。行クリックで
 *  selectAiCandidateCode()（既存関数）をそのまま使い、未検証フラグ・警告表示を
 *  解除する（挙動は既存の候補選択と同じ）。
 *  @param {boolean} missingCombo true=(b)組み合わせ判明済みだが表に無い／
 *    false・省略=(a)ムーブメントかケース素材自体が不明。文言のみ変える。 */
function renderWatchWorksheetUnverifiedWarning(badge, missingCombo) {
  if (!badge) return;
  var box = document.createElement('div');
  box.id = 'aiUnverifiedBox';
  box.className = 'ai-unverified-box';

  var warn = document.createElement('div');
  warn.className = 'ai-reason';
  warn.style.color = '#b3261e';
  warn.style.fontWeight = 'bold';
  warn.textContent = missingCombo
    ? '⚠ 腕時計のムーブメント種別／ケース素材の組み合わせが Watch Worksheet の表にありません。表から選んでください。'
    : '⚠ 腕時計のムーブメント種別／ケース素材を判定できませんでした。Watch Worksheet の表から選んでください。';
  box.appendChild(warn);

  var listWrap = document.createElement('div');
  listWrap.className = 'ai-unverified-candidates';

  WATCH_WORKSHEET_HTS.forEach(function(entry) {
    var clean = stripDots(entry.code);
    var vr = verifyHtsCode(clean);
    var desc = (vr.status === 'exact' || vr.status === 'parent8') ? vr.desc : entry.desc;
    var duty = (vr.status === 'exact' || vr.status === 'parent8') ? vr.duty : '(情報なし)';
    var row = document.createElement('div');
    row.className = 'search-result-item';
    row.innerHTML =
      '<div class="search-result-code">' + escapeHtml(clean) + '</div>' +
      '<div class="search-result-desc">' + escapeHtml(entry.desc) + '</div>' +
      '<div class="search-result-desc">税率: ' + escapeHtml(duty || '(情報なし)') + '</div>';
    row.addEventListener('click', function() {
      selectAiCandidateCode(clean, desc, duty);
    });
    listWrap.appendChild(row);
  });

  box.appendChild(listWrap);
  badge.appendChild(box);
}

/** showResultFromAi() の共通フィールド設定（leafKey/カテゴリ/ブランド/型番/国/
 *  Condition同期）。leafData は呼び出し側が先に確定させておくこと。 */
function applyAiCommonFields(aiData) {
  state.leafKey        = state.leafData.htsus;
  state.currentCategory = null;
  state.browseChapter   = null;
  state.brand     = aiData.brand   || '';
  state.model     = aiData.model   || '';
  state.country   = aiData.country || 'Japan';
  // 2026-08-13対応: titleの先頭に付くようになった状態表記(Used/New)とConditionの
  // ドロップダウン（inputCondition、選択肢は 'Pre-Owned' / 'New in Box'）が二重表記
  // （例: タイトルは"New ..."なのにConditionは中古のまま）にならないよう、
  // AIが判定したtitleの先頭語からConditionの初期値を同期する。titleが"New"で
  // 始まる場合のみ'New in Box'、それ以外（"Used"または判定不能）は現状どおり
  // 'Pre-Owned'を既定にする（TSCAの「不明ならUsed」判定基準と揃える）。
  state.condition = /^new\b/i.test(aiData.title || '') ? 'New in Box' : 'Pre-Owned';
}

/** コードが公式データで確定した場合（最初のAI応答がそのまま見つかった場合、または
 *  差し戻し再選定でAIが候補から選び直した場合）の共通処理。extraReasonLine が
 *  あれば、AI判定理由の下にもう1行 .ai-reason として追加表示する（再選定の説明）。 */
function applyVerifiedAiResult(aiData, code, desc, duty, extraReasonLine) {
  state.leafData = {
    htsus: code,
    hs6:   code.substring(0, 6),
    desc:  desc || aiData.description || '',
    duty:  duty || '(情報なし)'
  };
  state.aiCodeUnverified = false;
  applyAiCommonFields(aiData);

  showResult();
  document.getElementById('inputTitle').value = sanitizeBrandPlaceholder(aiData.title || '');
  renderAiResultBadge(aiData, extraReasonLine, null);
}

/** コードが公式データで確定できなかった場合（差し戻し再選定も失敗、または
 *  再選定自体を行わなかった場合）の共通処理。従来の「未検証」表示をそのまま行う。 */
function applyUnverifiedAiResult(aiData, clean) {
  state.leafData = {
    htsus: clean,
    hs6:   normalizeHtsno(aiData.hs6 || '') || clean.substring(0, 6),
    desc:  aiData.description || '',
    duty:  ''
  };
  state.aiCodeUnverified = true;
  applyAiCommonFields(aiData);

  showResult();
  document.getElementById('inputTitle').value = sanitizeBrandPlaceholder(aiData.title || '');
  renderAiResultBadge(aiData, null, clean);
}

/** #aiResultBadge の中身（AI判定理由・年齢表記警告・任意の追加行）を描画する。
 *  unverifiedClean が渡された場合は、さらに renderAiUnverifiedWarning() で
 *  赤い警告と候補一覧を追加する（コードが確定できなかった場合のみ）。 */
function renderAiResultBadge(aiData, extraReasonLine, unverifiedClean) {
  var badge = document.getElementById('aiResultBadge');
  if (!badge) return;

  // 年齢表記の機械ガード（2026-08-13追加。TSCA機能のtscaFindInvalidAgeLabels()を流用し、
  // TSCA共通基準の判定にする）。この画面は既存仕様どおり「For Ages X+」という任意の
  // 年齢も許容しており、人が確認・修正してから次へ進む前提のため、TSCA/GNR/FedExのような
  // 生成ブロックはせず、タイトルはそのまま欄に入れた上で警告メッセージを表示するのみとする。
  var ageWarning = tscaFindInvalidAgeLabels(aiData.title || '');

  var reasonText = aiData.reason ? '💡 ' + aiData.reason : '';
  var extraHtml = extraReasonLine ? '<div class="ai-reason">' + escapeHtml(extraReasonLine) + '</div>' : '';
  var ageWarningHtml = ageWarning.length
    ? '<div class="ai-reason" style="color:#b3261e;">⚠ ' +
      escapeHtml('年齢表記「' + ageWarning.join('」「') + '」を確認してください。他セラーの表記をそのままコピーしていないか、Age 13+/15+の固定値が適切か見直してください。') +
      '</div>'
    : '';
  badge.innerHTML = '✨ <strong>AI入力補助</strong> — 内容を確認・修正してから次へ進んでください' +
    (reasonText ? '<div class="ai-reason">' + escapeHtml(reasonText) + '</div>' : '') +
    extraHtml +
    ageWarningHtml;
  badge.style.display = '';

  if (unverifiedClean) {
    renderAiUnverifiedWarning(badge, unverifiedClean);
  }
}

/** AIコードが公式データに見つからなかった時に使う、近い公式コードの候補一覧を集める。
 *  showResultFromAi()（差し戻し再選定のAI呼び出しに渡す。最大60件に絞るのは呼び出し側）
 *  と renderAiUnverifiedWarning()（人間向け表示。最大25件に絞るのは呼び出し側）の
 *  両方から呼ぶ共通実装。ここでは件数を絞らず、見つかった葉ノードを全て返す。
 *  葉ノードは「10桁コード」とは限らない。search_index.json には、10桁の統計品目番号に
 *  枝分かれしない8桁コードがそのまま葉になっている項目が多数ある（例: 9103.10.20 / .40 /
 *  .80 は8桁のまま葉で、10桁の子は無い）。そのため「8桁 or 10桁のコードを集め、その中で
 *  他の収集済みコードの厳密な接頭辞になっているもの（＝下に枝があるので葉ではない
 *  中間ノード）を除外する」方式で葉ノードを判定する。前6桁が一致する候補が無ければ
 *  前4桁にフォールバックする。 */
function collectHtsCandidates(aiClean) {
  var clean = aiClean || '';
  var prefix6 = clean.substring(0, 6);
  var prefix4 = clean.substring(0, 4);

  function collect(prefix) {
    if (!prefix || !state.searchIndex) return [];
    var matched = [];
    state.searchIndex.forEach(function(item) {
      if (!item.h) return;
      var nc = normalizeHtsno(item.h);
      if (nc.length !== 8 && nc.length !== 10) return; // 葉候補（8桁 or 10桁）のみ
      if (nc.indexOf(prefix) === 0) matched.push({ code: nc, desc: item.d || '', duty: item.g || '' });
    });
    var codes = matched.map(function(m) { return m.code; });
    return matched.filter(function(m) {
      // 自分より長い別コードが、自分を厳密な接頭辞として持つなら、自分は
      // 葉ではない中間ノード（下に枝がある）なので除外する。
      return !codes.some(function(other) {
        return other !== m.code && other.length > m.code.length && other.indexOf(m.code) === 0;
      });
    });
  }

  var candidates = collect(prefix6);
  if (candidates.length === 0) candidates = collect(prefix4);
  return candidates;
}

/** showResultFromAi()、および復元時の再検証（restoreProgress）が、コードが
 *  公式HTSデータに見つからなかった時に呼ぶ。showResultFromAi専用の値には依存しない
 *  （badge と aiClean だけを見る。AI呼び出しは一切行わない — restoreProgress からも
 *  安全に直接呼べる）。
 *  #aiResultBadge の中に赤い警告文と、コード前6桁（ヒットなしなら前4桁）が一致する
 *  公式の葉ノード（collectHtsCandidates() が返す8桁 or 10桁コード）候補一覧を
 *  クリック可能な行として追加する（表示は最大25件）。行クリックで
 *  selectAiCandidateCode() を呼び、そのコードを確定させる。 */
function renderAiUnverifiedWarning(badge, aiClean) {
  var box = document.createElement('div');
  box.id = 'aiUnverifiedBox';
  box.className = 'ai-unverified-box';

  var warn = document.createElement('div');
  warn.className = 'ai-reason';
  warn.style.color = '#b3261e';
  warn.style.fontWeight = 'bold';
  warn.textContent = '⚠ AIが提示したコード ' + stripDots(aiClean) +
    ' は公式HTSデータに存在しません。下の候補から実在するコードを選ぶか、手入力・検索で確定してください。';
  box.appendChild(warn);

  var candidates = collectHtsCandidates(aiClean);

  var listWrap = document.createElement('div');
  listWrap.className = 'ai-unverified-candidates';

  if (candidates.length === 0) {
    var none = document.createElement('div');
    none.className = 'search-no-results';
    none.textContent = '近いコードの候補が見つかりませんでした。手入力・検索でコードを確定してください。';
    listWrap.appendChild(none);
  } else {
    candidates.slice(0, 25).forEach(function(cand) {
      var row = document.createElement('div');
      row.className = 'search-result-item';
      row.innerHTML =
        '<div class="search-result-code">' + escapeHtml(stripDots(cand.code)) + '</div>' +
        '<div class="search-result-desc">' + escapeHtml(cand.desc) + '</div>' +
        '<div class="search-result-desc">税率: ' + escapeHtml(cand.duty || '(情報なし)') + '</div>';
      row.addEventListener('click', function() {
        selectAiCandidateCode(cand.code, cand.desc, cand.duty);
      });
      listWrap.appendChild(row);
    });
    if (candidates.length > 25) {
      var more = document.createElement('div');
      more.className = 'search-no-results';
      more.textContent = '他 ' + (candidates.length - 25) + ' 件（検索機能で絞り込んでください）';
      listWrap.appendChild(more);
    }
  }

  box.appendChild(listWrap);
  badge.appendChild(box);
}

/** AI未検証コードの候補一覧で、実在する候補が選ばれた時に呼ぶ。leafData を
 *  公式データで確定し、未検証フラグと警告表示・ブロックメッセージを解除する。 */
function selectAiCandidateCode(clean, desc, duty) {
  state.leafData = {
    htsus: clean,
    hs6: clean.substring(0, 6),
    desc: desc || '',
    duty: duty || '(情報なし)',
    title_template: templateForCode(clean)
  };
  state.leafKey = clean;
  state.aiCodeUnverified = false;

  document.getElementById('resultHtsus').textContent = stripDots(clean);
  document.getElementById('resultHs6').textContent = stripDots(state.leafData.hs6 || '');
  document.getElementById('resultDesc').textContent = state.leafData.desc;
  document.getElementById('resultDuty').textContent = state.leafData.duty;
  var manualInput = document.getElementById('manualHtsus');
  if (manualInput) manualInput.value = stripDots(clean);

  renderCpscAlert(clean);
  saveProgress(); // 候補で確定したコードを保存し、復元時に旧い未検証コードへ戻らないようにする
  // 候補には8桁までしか公式データが無い行（例: 9102.29.60系）もそのまま含まれる
  // ため、ここでも verifyHtsCode() ベースのラベル・注記表示を更新する
  // （10桁未満なら goToConfirm() 側の桁数ガードで先へ進めない）。
  updateHtsStatSuffixDisplay();

  var box = document.getElementById('aiUnverifiedBox');
  if (box) box.remove();
  var resultMsg = document.getElementById('resultMessage');
  if (resultMsg) resultMsg.style.display = 'none';
}

// -------------------------------------------------------
// ホーム: AIでTSCA書類を作成する（開いているページ→TSCA商品説明を自動生成）
// -------------------------------------------------------

/** TSCAフォーム内のAI入力補助バッジの表示切り替え */
function showTscaAiResultBadge(show) {
  var el = document.getElementById('tscaAiResultBadge');
  if (el) el.style.display = show ? '' : 'none';
}

/** AI生成の共通システムプロンプト（通関用タイトル＋詳細説明のJSONを返させる）。
 *  title の文字数の目安（合計で最大85文字）は、様式の商品説明欄の拡張後の幅
 *  (TSCA_DESC_MAX_WIDTH=450pt) に太字(Helvetica-Bold 10pt)で収まる文字数を
 *  pdf-libのwidthOfTextAtSizeで実測して決めた（平均約5.1pt/文字 → 450ptで約88文字。
 *  太字・大文字が多い場合の余裕をみて上限85文字とした）。
 *  玩具・コレクティブルの年齢文 ", Not for Children (Age 15+)" は28文字・実測129.2pt
 *  固定なので、年齢文より前の本文は約55文字以下を目安とする（55文字×約5.1pt＋129.2pt
 *  ≒ 410pt < 450pt。85文字上限との整合も実測確認済み）。
 *  タイトルが実際に1行幅へ収まるかは、AI生成直後（tscaFinalizeAiTitle。超過時は
 *  1回だけAIに短縮を再依頼）と、確認画面へ進む前・PDF生成時の両方で機械的に
 *  再チェックされる（収まらない場合はエラー表示して止める。黙って切らない）。
 *  年齢文の方針（2026-07-16 ユーザー承認）: コレクター品・玩具は Age 15+ に統一、
 *  トレカ・カードゲームのみ Age 13+。ページ上の他セラー由来の年齢表記（4+等）は無視。
 *  タイトルのConditionは「Used」のみ（2026-07-16 ユーザー指示。"(secondhand)"は
 *  冗長のためタイトルから削除して定型部分を13字軽くする。description側はCPSC上の
 *  理由から従来どおり "Used (secondhand)" を維持）。
 *  sourceLabel は元情報の呼び方（"product page information" or "given text"）。 */
function tscaAiSystemPrompt(sourceLabel) {
  return [
    'You are helping prepare a US customs document (FedEx TSCA certification) for a shipment',
    'of used/secondhand consumer goods exported from Japan to the US.',
    'Given the ' + sourceLabel + ' below, produce BOTH of the following in English.',
    'Factual, no exaggeration, no marketing or promotional language.',
    '1. "title" - a short customs product title for ONE line of the form:',
    '   - ONE single line only (no line breaks). NEVER exceed 85 characters in total, including the',
    '     age statement. The 85-character limit is an ABSOLUTE requirement, not a target.',
    '   - Prioritize fitting over completeness: shorten or omit the brand name if needed.',
    '   - For toys and collectibles (see the age statement rules below), use this exact format',
    '     (no quotes around the product name, no comma before the age statement):',
    '     <Condition> <Brand> <short product name> <item type> For Ages NN+',
    '   - For all other products (kitchenware, clothing, electronics, etc.), use this format',
    '     with NO age statement:',
    '     <Condition> <Brand> <short product name> <item type>',
    '   - The angle brackets above are placeholder labels only, never print literal brackets. <Brand> is',
    '     optional: when the brand is unknown or the item is unbranded, OMIT that word entirely — never',
    '     write "Unbranded", "No Brand", "Generic", or empty brackets [] in its place.',
    '   - Age statement rules (FIXED values, appended at the END of the title):',
    '     * Trading cards and card games: append " For Ages 13+". Always exactly 13+.',
    '     * ALL other toys and collectibles - anime/manga figures, character goods, plush toys,',
    '       model kits, dolls, AND toys meant for actual play: append " For Ages 15+".',
    '       These are exported as collector items for adults, so Age 15+ is ALWAYS used,',
    '       even for products originally marketed to young children.',
    '     * IGNORE any age label that appears in the ' + sourceLabel + ' (e.g. "4+", "Ages 3 and up",',
    '       "対象年齢6歳以上"). Such labels come from the manufacturer or other sellers and MUST NOT be',
    '       copied into the title. Use ONLY the fixed values above: For Ages 13+ for trading cards and',
    '       card games, For Ages 15+ for every other toy or collectible.',
    '     * Omit the age statement only when the product is not a toy or collectible.',
    '   - Character budget (how to ALWAYS stay within 85 characters):',
    '     * The fixed parts (condition + brand + item type + age statement) already use about',
    '       25-45 characters, so keep the product name to just the core character/product name',
    '       (e.g. "Ultimate Madoka & Devil Homura" -> "Madoka & Homura").',
    '     * OMIT the brand name whenever the total would otherwise exceed 85 characters.',
    '     * Use the shortest generic noun for the item type (Figure / Plush / Trading Card / Model Kit).',
    '   - The fixed suffix " For Ages 15+" is about 14 characters, so keep the rest of the title',
    '     to roughly 70 characters or less.',
    '   - Example (figure): Used Medicom Toy Mickey Mouse Figure For Ages 15+',
    '   - Example (trading card): Used Pikachu Trading Card For Ages 13+',
    '   - Example (non-toy, no age statement): Used Sakura Blossom Ceramic Coffee Mug',
    '2. "description" - a detailed factual description:',
    '   - One factual sentence starting with the condition, then item type, product name in quotes, and brand,',
    '     followed by a "Materials:" bullet list. Maximum 350 characters total.',
    '   - ALWAYS include the material composition, because FedEx may ask about materials.',
    '   - Use explicit line breaks exactly like this:',
    '     <one factual sentence>',
    '     Materials:',
    '     - <material name (full chemical name in parentheses if applicable)>: approx. <percent>%',
    '     - <material name>: approx. <percent>%',
    'Condition rules (both the title and the description MUST state the condition):',
    '- In the "title", write the condition as just "Used" or "New". Do NOT write "(secondhand)"',
    '  in the title - the one-line form is too narrow for it.',
    '- In the "description", write "Used (secondhand)" or "New" (KEEP "(secondhand)" there).',
    '- If the ' + sourceLabel + ' indicates a secondhand item (中古, used, pre-owned, 目立った傷や汚れなし, etc.), the item is Used.',
    '- Write "New" ONLY when the ' + sourceLabel + ' clearly states the item is new/unused/unopened (新品, 未使用, 未開封, etc.).',
    '- If the condition cannot be determined, treat the item as Used (items handled by this tool come from Japanese secondhand marketplaces).',
    'Material rules (for the description):',
    '- If the ' + sourceLabel + ' states materials (素材, 材質, "Material", etc.), use them, translated into standard English material names. This takes priority.',
    '- Otherwise use the industry-standard composition for the product category (e.g. painted finished figures = PVC approx. 90% / ABS approx. 10%; trading cards and board games = paper and cardboard; plush toys = polyester fabric and stuffing).',
    '- Give each material an approximate percentage prefixed with "approx.", adding up to roughly 100%.',
    '- Write a percentage WITHOUT "approx." only when that exact figure is explicitly stated in the ' + sourceLabel + '.',
    '- List at most 4 materials.',
    'Return ONLY a single JSON object with exactly the keys "title" and "description".',
    'No markdown, no code fences, no explanation. Example output:',
    '{"title": "Used Son Goku Figure For Ages 15+", "description": "Used (secondhand) painted finished figure \\"Son Goku\\" by Banpresto.\\nMaterials:\\n- PVC (polyvinyl chloride): approx. 90%\\n- ABS (acrylonitrile butadiene styrene): approx. 10%"}'
  ].join('\n');
}

/** AI応答テキストから {title, description} を取り出す。コードフェンス（```json）や前後の
 *  説明文が混ざっていても、最初の '{' から最後の '}' までをJSONとして解析する。
 *  解析できない・titleが無い場合は Error を投げる（呼び出し側の.catchでエラー表示に落ち、
 *  ボタンは通常どおり復帰する。拡張機能自体は落とさない）。 */
function tscaParseAiJson(content) {
  var s = (content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  var start = s.indexOf('{');
  var end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('AIの応答がJSON形式ではありませんでした');
  var obj;
  try {
    obj = JSON.parse(s.slice(start, end + 1));
  } catch (e) {
    throw new Error('AIの応答（JSON）を解析できませんでした');
  }
  var title = (typeof obj.title === 'string') ? obj.title.replace(/\s+/g, ' ').trim() : '';
  var description = (typeof obj.description === 'string') ? obj.description.trim() : '';
  if (!title) throw new Error('AIの応答にタイトル(title)が含まれていませんでした');
  return { title: title, description: description };
}

/** OpenAI Chat Completions を呼び、応答を tscaParseAiJson で {title, description} に変換して
 *  cb(null, result) で返す共通処理。失敗（HTTP/空応答/不正JSON）は cb(err, null)。
 *  エンドポイント・モデル・認証は既存のOpenAI利用パターンをそのまま踏襲する。 */
function tscaCallAiJson(systemPrompt, userContent, cb) {
  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.openaiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      max_completion_tokens: 400
    })
  })
  .then(function(r) {
    if (!r.ok) {
      return r.json().then(function(errBody) {
        throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status));
      });
    }
    return r.json();
  })
  .then(function(data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    cb(null, tscaParseAiJson(content));
  })
  .catch(function(e) {
    cb(e, null);
  });
}

/** 開いているページをAIで分析し、TSCA用の英語商品説明を生成して入力欄（下書き）にセットする共通処理。
 *  ホームの赤ボタン（tscaAiBtn）・TSCAフォーム内のボタン（tscaAiFromPageBtn）の両方から呼ばれる。
 *  複数商品（同梱発送）の運用: このボタンを押すと、直前の入力欄の内容が自動的に商品リストへ
 *  確定されてから、新しいページの説明が入力欄にセットされる（下書き・編集中の扱いはどちらの
 *  ボタンでも同じ挙動に統一する）。
 *  btn: 処理中に無効化するボタン要素。msg: 進捗・エラーメッセージの表示先。
 *  openSection: true ならホーム→TSCAフォームへの画面遷移（openTscaSection）を行う（ホーム赤ボタン用）。
 *    false なら画面遷移しない（フォーム内ボタン用。既にフォームが表示されており、openTscaSection →
 *    tscaEnterForm を呼ぶと「商品0件・下書き空」のとき isFreshStart 扱いになって Waybill・証明区分・
 *    Certifier 欄などの入力済み値がリセットされてしまうため）。 */
function runTscaAiFromPageFlow(btn, msg, openSection) {
  if (!state.openaiKey) {
    showMessage(msg, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    msg.style.display = '';
    return;
  }

  // 前回の下書きが入力欄に残っていれば、先に商品リストへ確定させる
  tscaCommitDraft();

  btn.disabled = true;
  showMessage(msg, 'info', '分析中…');
  msg.style.display = '';

  getPageInfo(function(pageInfo, errReason) {
    if (!pageInfo) {
      btn.disabled = false;
      msg.style.display = 'none';
      if (openSection) openTscaSection();
      var aiMsg1 = document.getElementById('tscaAiMsg');
      showMessage(aiMsg1, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品情報は手動で入力してください。');
      return;
    }
    callTscaDescriptionAi(pageInfo, function(err, result) {
      if (err || !result) {
        btn.disabled = false;
        msg.style.display = 'none';
        if (openSection) openTscaSection();
        var aiMsg2 = document.getElementById('tscaAiMsg');
        showMessage(aiMsg2, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー') + '。商品情報は手動で入力してください。');
        return;
      }
      // 幅チェック→（超過なら1回だけ自動短縮リトライ）→年齢ガード。
      // リトライ中もボタンは無効のまま・進行表示はボタン脇の msg に出る。
      // エラーがあってもタイトルは欄に入れたまま（ユーザーが修正できるように）、
      // 確認画面へ進む前の最終ゲート（tscaGoToConfirm）でも同じ検査で再度ブロックされる。
      tscaFinalizeAiTitle(result, msg, function(finalTitle, errText) {
        btn.disabled = false;
        msg.style.display = 'none';
        if (openSection) openTscaSection();
        document.getElementById('tscaProductTitle').value = finalTitle;
        document.getElementById('tscaProductDesc').value = result.description;
        showTscaAiResultBadge(true);
        if (errText) {
          var aiMsg3 = document.getElementById('tscaAiMsg');
          showMessage(aiMsg3, 'error', errText);
        }
      });
    });
  });
}

/** 開いているページの情報からTSCA用の {title, description}（通関用タイトル＋詳細説明）を生成する。
 *  cb(err, result): 成功時 result = { title, description }。 */
function callTscaDescriptionAi(pageInfo, cb) {
  var lines = [
    'Product URL: ' + pageInfo.url,
    'Product name: ' + (pageInfo.productName || '')
  ];
  if (pageInfo.brand)       lines.push('Brand: ' + pageInfo.brand);
  if (pageInfo.condition)   lines.push('Condition: ' + pageInfo.condition);
  if (pageInfo.category)    lines.push('Category on site: ' + pageInfo.category);
  if (pageInfo.description) lines.push('Description: ' + pageInfo.description);

  tscaCallAiJson(tscaAiSystemPrompt('product page information'), lines.join('\n'), cb);
}

// -------------------------------------------------------
// TSCA証明書（FedEx）機能（v1.3.0）
// 様式PDF（ユーザー提供）の2ページ目（単発発送用）に、
// AcroFormを使わずHelveticaテキスト＋ポリライン(チェックマーク)を
// 直接焼き付けてフラット化したPDFを生成する。
// -------------------------------------------------------

/** 様式PDF（612x792pt, USレター）の2ページ目における各項目の座標。
 *  本日実際にFedExへ提出したPDF(TSCA_874297801136.pdf)をpdfplumberで
 *  実測して得た値（PDF標準の左下原点・pt単位）。 */
var TSCA_TEMPLATE_PAGE_INDEX = 1; // 3ページ構成の様式の2ページ目（単発発送用）
var TSCA_FONT_SIZE = 10;
/** 商品説明欄の折り返し幅(pt)。以前は様式の印字下線の範囲(280pt)だったが、
 *  下線をコードで右マージンまで延長する方式に変更したため全幅に拡大した。
 *  実測根拠: 記入開始x=87、延長後の下線右端 TSCA_DESC_LINE_END_X=540（下記）。
 *  540-87=453 から数ptの安全マージンを引いて450。 */
var TSCA_DESC_MAX_WIDTH = 450;
var TSCA_DETAILS_NOTE = 'Details: see attached product list.'; // 詳細を続紙へ送るときの案内文

/** 様式に印字済みの商品説明欄の下線（"_"グリフの連なり、Helvetica 約9.96pt）の右端。
 *  data/tsca_template.pdf 2ページ目をpdfplumberで文字単位に実測した値（x1=372.05〜372.11）。
 *  下線の延長描画はこの位置から開始する（0.6ptだけ重ねて隙間を防ぐ）。 */
var TSCA_DESC_PRINTED_END_X = 372.1;

/** 延長後の下線の右端。様式本文パラグラフの右端の実測値539.34pt（証明文言の段落、
 *  pdfplumberで全文字のx1を実測した最大値）に合わせて540とした。ページ幅612ptに対して
 *  右マージン72ptとなり、続紙ページのマージン(72pt)とも一致する。 */
var TSCA_DESC_LINE_END_X = 540;

/** 下線延長の描画位置と太さ。印字下線は Arial-BoldMT 9.96pt の "_" グリフで、
 *  生成PDFを200dpiでラスタライズしてインクのピクセル位置を実測した結果、
 *  インクの中心は記入ベースライン(TSCA_COORD.descRows[].y)の 3.5pt 下
 *  （1行目: ベースライン323.9に対しインク中心320.40）、太さ約1.05pt（3px/200dpi）。
 *  Helveticaの"_"グリフは位置(319.3)も太さも印字と合わないため、グリフではなく
 *  チェックマークと同じ drawLine で実測値どおりの水平線を引く。 */
var TSCA_DESC_LINE_Y_OFFSET = 3.5;   // 記入ベースラインから下線中心までの距離(pt)
var TSCA_DESC_LINE_THICKNESS = 1.05; // 印字下線の実測太さ(pt)

var TSCA_COORD = {
  date:           { x: 104.0, y: 690.9 },
  waybill:        { x: 307.0, y: 666.9 },
  companyName:    { x: 220.0, y: 507.96 },
  companyAddress: { x: 220.0, y: 484.92 },
  certifierName:  { x: 220.0, y: 461.9 },
  certifierTitle: { x: 220.0, y: 438.96 },
  certifierPhone: { x: 220.0, y: 415.9 },
  certifierEmail: { x: 220.0, y: 392.9 },
  signature:      { x: 220.0, y: 369.9 },
  descRows: [
    { x: 87.0, y: 323.9 },
    { x: 87.0, y: 300.84 },
    { x: 87.0, y: 277.92 },
    { x: 87.0, y: 254.88 },
    { x: 87.0, y: 231.84 },
    { x: 87.0, y: 208.92 },
    { x: 87.0, y: 185.88 }
  ]
};

/** Positive/Negative Certification チェックボックスの左下座標（AcroFormウィジェット実測値） */
var TSCA_CHECKBOX = {
  positive: { x0: 67.9464, y0: 619.411 },
  negative: { x0: 67.948,  y0: 527.526 }
};

/** チェックマーク（✓）のポリライン。ボックス左下からの相対オフセット。
 *  実際に手描きでチェックされたPDFのベクター線を実測して得た形状。 */
var TSCA_CHECK_OFFSETS = [
  { dx: 3.552,  dy: 9.974 },
  { dx: 7.552,  dy: 4.474 },
  { dx: 15.052, dy: 15.474 }
];

/** 下部フィールドの利用可能幅(pt)。data/tsca_template.pdf の2ページ目をpdfplumberで
 *  文字単位に実測し、各項目の下線（アンダースコアの連続）が実際に終わるx座標を求めて、
 *  そこから各項目の開始x座標（TSCA_COORDのx=220.0）を引いた値から、安全マージンを引いて決めた。
 *  実測値（下線終端x）: Company name/address ≈488.46、Certifier name/title ≈488.43〜488.44、
 *  Certifier phone/email/signature ≈493.94〜493.97（いずれも左下原点pt、フォームのページ幅612pt）。
 *  安全マージンとして実測値から約6〜8pt差し引いている。 */
var TSCA_FIELD_WIDTH = {
  companyName:    262,
  companyAddress: 262,
  certifierName:  262,
  certifierTitle: 262,
  certifierPhone: 268,
  certifierEmail: 268,
  signature:      268
};

/** 下部フィールドが幅に収まらない場合に許容する最小フォントサイズ(pt) */
var TSCA_MIN_FONT_SIZE = 7;

// ---- base64 <-> ArrayBuffer ヘルパー ----
function tscaArrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var chunkSize = 0x8000;
  var chunks = [];
  for (var i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

function tscaBase64ToUint8Array(base64) {
  var binary = atob(base64);
  var len = binary.length;
  var bytes = new Uint8Array(len);
  for (var i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function tscaFormatDateMMDDYYYY(d) {
  var mm = d.getMonth() + 1;
  var dd = d.getDate();
  return (mm < 10 ? '0' + mm : String(mm)) + '/' + (dd < 10 ? '0' + dd : String(dd)) + '/' + d.getFullYear();
}

/** ファイル名用の生成日（YYYYMMDD）。Waybill番号が未入力の場合のファイル名に使う。 */
function tscaFormatDateYYYYMMDD(d) {
  var mm = d.getMonth() + 1;
  var dd = d.getDate();
  return String(d.getFullYear()) + (mm < 10 ? '0' + mm : String(mm)) + (dd < 10 ? '0' + dd : String(dd));
}

/** サブビュー切り替え（#sectionTsca 内の .tsca-sub 要素のみ対象） */
function showTscaSub(id) {
  document.querySelectorAll('.tsca-sub').forEach(function(el) {
    el.style.display = (el.id === id) ? '' : 'none';
  });
}

/** 会社情報設定の「Name and Title」から氏名部分だけを取り出す（カンマ区切り想定） */
function tscaSplitNameTitle(nameTitle) {
  var s = (nameTitle || '').trim();
  var idx = s.indexOf(',');
  if (idx === -1) return { name: s, title: '' };
  return { name: s.substring(0, idx).trim(), title: s.substring(idx + 1).trim() };
}

/** #sectionTsca を開く。様式PDF（差し替え済みならそれ、なければ同梱の様式）で記入フォームへ直接進む。 */
function openTscaSection() {
  showSection('sectionTsca');
  tscaEnterForm();
}

/** 様式PDFの状態表示（差し替え済み／同梱）と差し替えリセットボタンの表示を更新する */
function tscaUpdateTemplateStatus() {
  chrome.storage.local.get(['_hsTscaTemplatePdf'], function(stored) {
    var hasCustom = !!stored._hsTscaTemplatePdf;
    state.tsca.templateLoaded = hasCustom;
    var statusEl = document.getElementById('tscaTemplateStatusText');
    var resetBtn = document.getElementById('tscaResetTemplateBtn');
    if (statusEl) {
      statusEl.textContent = hasCustom
        ? '差し替えた様式を使用中です。'
        : '同梱の様式（FedEx TSCA Certification）を使用中です。';
    }
    if (resetBtn) resetBtn.style.display = hasCustom ? '' : 'none';
  });
}

/** 様式PDFのバイト列を取得する。差し替え済みならchrome.storage.localから、
 *  なければ同梱の data/tsca_template.pdf を fetch(chrome.runtime.getURL(...)) で読み込む
 *  （拡張機能内のローカルファイル読み込みであり、外部通信ではない）。
 *  callback(bytes) または失敗時 callback(null, err) を呼ぶ。 */
function tscaGetTemplateBytes(callback) {
  chrome.storage.local.get(['_hsTscaTemplatePdf'], function(stored) {
    if (stored._hsTscaTemplatePdf) {
      callback(tscaBase64ToUint8Array(stored._hsTscaTemplatePdf));
      return;
    }
    fetch(chrome.runtime.getURL('data/tsca_template.pdf'))
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then(function(buf) { callback(new Uint8Array(buf)); })
      .catch(function(err) { callback(null, err); });
  });
}

/** ファイル選択時（差し替え）: PDFを読み込み、base64でローカル保存。ページ数を軽く検証（警告のみ）。 */
function tscaHandleFileSelect(file) {
  var msgEl = document.getElementById('tscaUploadMsg');
  if (!file) return;
  if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name || '')) {
    showMessage(msgEl, 'error', 'PDFファイルを選択してください。');
    return;
  }
  showMessage(msgEl, 'info', '読み込み中…');

  var reader = new FileReader();
  reader.onload = function(e) {
    var arrayBuffer = e.target.result;
    var base64 = tscaArrayBufferToBase64(arrayBuffer);

    if (typeof PDFLib === 'undefined') {
      showMessage(msgEl, 'error', 'PDF処理ライブラリの読み込みに失敗しました。拡張機能を再読み込みしてください。');
      return;
    }

    PDFLib.PDFDocument.load(arrayBuffer).then(function(doc) {
      var pageCount = doc.getPageCount();
      chrome.storage.local.set({ _hsTscaTemplatePdf: base64, _hsTscaPageCount: pageCount }, function() {
        state.tsca.templateLoaded = true;
        state.tsca.pageCount = pageCount;
        if (pageCount !== 3) {
          showMessage(msgEl, 'warn',
            '差し替えました。ただしページ数が想定（3ページ）と異なります（' + pageCount + 'ページ）。' +
            '様式が違う可能性がありますが、このまま続行できます。2ページ目が単発発送用の様式であることをご確認ください。' +
            '文字の位置がずれる可能性があります。');
        } else {
          showMessage(msgEl, 'success', '差し替えた様式PDFを読み込みました（3ページ構成を確認しました）。');
        }
        tscaUpdateTemplateStatus();
      });
    }).catch(function(err) {
      showMessage(msgEl, 'error', 'PDFの読み込みに失敗しました: ' + (err && err.message ? err.message : String(err)));
    });
  };
  reader.onerror = function() {
    showMessage(msgEl, 'error', 'ファイルの読み込みに失敗しました。');
  };
  reader.readAsArrayBuffer(file);
}

/** 差し替えた様式PDFを削除し、同梱の様式に戻す */
function tscaResetTemplate() {
  chrome.storage.local.remove(['_hsTscaTemplatePdf', '_hsTscaPageCount'], function() {
    state.tsca.templateLoaded = false;
    state.tsca.pageCount = null;
    document.getElementById('tscaFileInput').value = '';
    var msgEl = document.getElementById('tscaUploadMsg');
    msgEl.style.display = 'none';
    tscaUpdateTemplateStatus();
  });
}

/** 記入フォーム表示。既定値・会社情報設定からのプリフィルを行う。
 *  同梱発送で複数商品を登録する運用（商品ページを切り替えて赤ボタンを押し直す）に対応するため、
 *  商品リスト（state.tsca.products）と入力中の下書き（#tscaProductDesc）が既にある場合は
 *  「作業継続中のドキュメント」とみなし、Date/Waybill/会社情報などはリセットしない。
 *  商品リストも下書きも空の場合のみ「新規ドキュメント」として初期値を入れ直す。 */
function tscaEnterForm() {
  tscaUpdateTemplateStatus();

  // フォームに入った時点で「PDF完了」フラグを解除する（＝入力保持モードに戻す）。
  // PDF生成後にフォームへ戻って編集を続けるケースで、後から「ホームへ」を押しても
  // 編集内容が黙って消えないようにするため。
  state.tsca.completed = false;

  var draftEl = document.getElementById('tscaProductDesc');
  var titleDraftEl = document.getElementById('tscaProductTitle');
  var isFreshStart = (state.tsca.products.length === 0) && !draftEl.value.trim() &&
    !(titleDraftEl && titleDraftEl.value.trim());

  if (isFreshStart) {
    document.getElementById('tscaDate').value = tscaFormatDateMMDDYYYY(new Date());
    document.getElementById('tscaWaybill').value = '';
    document.getElementById('tscaCertNegative').checked = true;
    document.getElementById('tscaCertPositive').checked = false;

    var nt = tscaSplitNameTitle(state.company.nameTitle);
    document.getElementById('tscaCertifierName').value  = state.company.certifierName || nt.name || '';
    document.getElementById('tscaCertifierTitle').value = state.company.certifierTitle || nt.title || '';
    document.getElementById('tscaCertifierPhone').value = state.company.phone || '';
    document.getElementById('tscaCertifierEmail').value = state.company.email || '';
    document.getElementById('tscaCompanyName').value    = state.company.name || '';
    document.getElementById('tscaCompanyAddress').value = state.company.address || '';
  }

  var aiMsg = document.getElementById('tscaAiMsg');
  if (aiMsg) aiMsg.style.display = 'none';
  showTscaAiResultBadge(false);
  tscaUpdateAddProductBtnLabel();
  tscaRenderProductList();

  // 設定にCertifier情報が何も保存されていなければ、設定画面への案内を表示
  var hintEl = document.getElementById('tscaSettingsHint');
  if (hintEl) {
    var hasCertifierInfo = !!(state.company.certifierName || state.company.phone || state.company.email);
    hintEl.style.display = hasCertifierInfo ? 'none' : '';
  }

  showTscaSub('tscaSubForm');
}

/** AIで英語の通関用タイトル・詳細説明を生成（既存のOpenAI利用パターンを踏襲）。
 *  タイトル欄・詳細欄のどちらに書かれた内容でも元情報として使い、
 *  生成結果（title + description）を両方の欄にセットする。 */
function tscaGenerateDescription() {
  var msgEl = document.getElementById('tscaAiMsg');
  var btn = document.getElementById('tscaAiDescBtn');
  var titleEl = document.getElementById('tscaProductTitle');
  var textEl = document.getElementById('tscaProductDesc');

  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }
  var source = (titleEl.value.trim() + '\n' + textEl.value.trim()).trim();
  if (!source) {
    showMessage(msgEl, 'error', '商品名など、元になる情報を先に入力してください（日本語可）。');
    return;
  }

  btn.disabled = true;
  showMessage(msgEl, 'info', '生成中…');

  tscaCallAiJson(tscaAiSystemPrompt('given text'), source, function(err, result) {
    if (err || !result) {
      btn.disabled = false;
      showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー'));
      return;
    }
    // 幅チェック→（超過なら1回だけ自動短縮リトライ）→年齢ガード。
    // リトライ中もボタンは無効のまま・進行表示は msgEl に出る。
    // エラーがあってもタイトルは欄に入れたまま（ユーザーが修正できるように）、
    // 確認画面へ進む前の最終ゲート（tscaGoToConfirm）でも同じ検査で再度ブロックされる。
    tscaFinalizeAiTitle(result, msgEl, function(finalTitle, errText) {
      btn.disabled = false;
      titleEl.value = finalTitle;
      textEl.value = result.description;
      if (errText) {
        showMessage(msgEl, 'error', errText);
        return;
      }
      msgEl.style.display = 'none';
    });
  });
}

// -------------------------------------------------------
// TSCA証明書: 複数商品（同梱発送）対応の商品リスト管理
// -------------------------------------------------------

/** #tscaProductDesc の入力内容を整形して返す。改行(\n)は保持する（AIが生成する説明文は
 *  "\nMaterials:\n- ..." のような箇条書き形式のため、改行を潰すと tscaWrapDescription が
 *  各行を独立した1行として折り返せなくなる）。各行内の連続空白は1つにまとめ、行ごとに
 *  前後の空白を除去し、空行は詰める（行番号がずれないように）。 */
function tscaNormalizeProductText(raw) {
  return (raw || '')
    .split(/\r?\n/)
    .map(function(s) { return s.replace(/[ \t]+/g, ' ').trim(); })
    .filter(function(s) { return s; })
    .join('\n')
    .trim();
}

/** タイトル入力欄の内容を1行に正規化する（改行・連続空白は1スペースに） */
function tscaNormalizeTitleText(raw) {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

// -------------------------------------------------------
// TSCA証明書: タイトルの年齢表記の機械検査
// -------------------------------------------------------

/** 年齢表記エラーの共通メッセージ（AI生成直後・確認前検証で同一文言を使う） */
var TSCA_AGE_LABEL_ERROR =
  '年齢表記は Age 13+（トレカ・カードゲーム）または Age 15+（その他の玩具・コレクター品）' +
  'のみ使用できます。タイトルを修正してください';

/** タイトル内の年齢表記を機械的に検出し、13/15 以外の年齢が含まれていれば
 *  その表記文字列の配列を返す（問題なければ空配列）。
 *  AIがページ上の他セラー由来の年齢表記（4+ 等）をコピーしてしまう問題への
 *  決定的なガード。プロンプトの指示には頼らない。黙って書き換え・削除はしない
 *  （検出したら呼び出し側でエラー表示して止め、修正はユーザーが行う）。
 *
 *  検出パターン（大文字小文字問わず）:
 *   A) 「Age/Ages + 数字 + (+ / and up / or older / and over / & up)」の組み合わせ。
 *      例: "Age 13+" "For Ages 4+" "Ages 3 and up" "AGE 6 & UP"
 *      数字の後に + や and up 等の年齢マーカーを必須にすることで、
 *      商品名中の "Ice Age 3" のような語を年齢と誤判定しない。
 *   B) 裸の「数字+」。ただし誤検知を避けるため、
 *      「数字がトークンの先頭（行頭・空白・カンマ・開き括弧・引用符の直後）で始まり、
 *       かつ 数字+ が末尾またはカンマ直前（閉じ括弧・引用符は挟んでよい）にある」
 *      場合のみ年齢とみなす。例: "... Toy 4+" "... (4+)" はB該当、
 *      "RX-78-2" "TD-384" "Figure #4" は + が無い・トークン先頭でないため非該当。
 *      "DMC-GF7+" のような型番末尾の + も、数字が英字・ハイフンに続いておりトークン
 *      先頭でないため非該当。 */
function tscaFindInvalidAgeLabels(title) {
  var t = String(title || '');
  var invalid = [];
  var m, n;

  // A) Age/Ages という語 + 数字 + 年齢マーカー
  var reWord = /\bages?\s*:?\s*(\d{1,3})\s*(?:\+|(?:and|&|or)\s+(?:up|older|over|above))/gi;
  while ((m = reWord.exec(t)) !== null) {
    n = parseInt(m[1], 10);
    if (n !== 13 && n !== 15) invalid.push(m[0].replace(/\s+/g, ' ').trim());
  }

  // B) 裸の「数字+」（トークン先頭始まり・末尾またはカンマ直前のみ）
  var reBare = /(^|[\s,("'“])(\d{1,3})\s*\+(?=[)"'”]*\s*(?:$|,))/g;
  while ((m = reBare.exec(t)) !== null) {
    n = parseInt(m[2], 10);
    if (n !== 13 && n !== 15) invalid.push(m[2] + '+');
  }

  // 重複表記を除去（AとBの両方に一致した場合など）
  return invalid.filter(function(v, i) { return invalid.indexOf(v) === i; });
}

// -------------------------------------------------------
// TSCA証明書: AI生成タイトルの幅チェック＋自動短縮リトライ
// -------------------------------------------------------

/** タイトル幅超過エラーの共通メッセージ */
var TSCA_TITLE_WIDTH_ERROR =
  'タイトルが様式の1行（英語で約85文字が上限の目安）に収まりません。' +
  'タイトル欄を手動で短くしてください（商品名は核心部分だけ残す・ブランド名を外す等）。';

/** タイトルが様式の1行幅（太字10pt・TSCA_DESC_MAX_WIDTH=450pt）に収まるかを判定して
 *  cb(fits) を呼ぶ。確認前ゲート（tscaGoToConfirm→tscaBuildFormLayout）と同一基準。
 *  PDFLibが使えない環境では判定せず true を返す（その場合も確認前ゲート・PDF生成時に
 *  必ず同じ基準で再チェックされるため、すり抜けて出力されることはない）。 */
function tscaTitleFitsWidth(title, cb) {
  if (!title || typeof PDFLib === 'undefined') { cb(true); return; }
  PDFLib.PDFDocument.create().then(function(doc) {
    return doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
  }).then(function(bold) {
    cb(bold.widthOfTextAtSize(title, TSCA_FONT_SIZE) <= TSCA_DESC_MAX_WIDTH);
  }).catch(function() { cb(true); });
}

/** 幅超過タイトルの短縮をAIに1回だけ再依頼するときのシステムプロンプト。
 *  Condition と年齢サフィックスは維持させ、商品名の短縮・ブランド省略だけを行わせる。 */
function tscaShortenTitlePrompt() {
  return [
    'The customs product title below is too long to fit on one line of a US customs form.',
    'Rewrite it so that the WHOLE title is 85 characters or fewer. This is an ABSOLUTE requirement.',
    'Rules:',
    '- Keep the same overall format and meaning. Do not add anything new.',
    '- Keep the condition word at the start as just "Used" or "New". If the title starts with',
    '  "Used (secondhand)", shorten that to "Used".',
    '- If an age statement suffix like " For Ages 15+" is present, keep it',
    '  EXACTLY unchanged at the end.',
    '- Shorten the product name to at most 20 characters, keeping only the core',
    '  character/product name (e.g. "Ultimate Madoka & Devil Homura" -> "Madoka & Homura").',
    '- Remove the brand name if needed.',
    'Return ONLY a JSON object: {"title": "<shortened title>"}. No markdown, no explanation.'
  ].join('\n');
}

/** AI生成直後のタイトル受け入れ共通処理。
 *  1) 幅チェック（太字10pt・450pt。確認前ゲートと同一基準）
 *  2) 超過していたら自動で「1回だけ」AIに短縮を再依頼（description は1回目の結果を
 *     維持し、title だけ差し替える）。リトライ中は msgEl に進行表示を出す。
 *  3) 最終タイトルに年齢ガード（tscaFindInvalidAgeLabels）を適用。
 *  done(finalTitle, errText) を必ず1回呼ぶ。errText は null（問題なし）または
 *  ユーザー向けエラーメッセージ（幅超過と年齢violationの両方があれば改行で併記）。
 *  このコードがタイトルを機械的に切り捨てることはない（黙って切らない原則）。
 *  超過が解消しない場合もタイトルは欄に残し、修正はユーザーが行う。 */
function tscaFinalizeAiTitle(result, msgEl, done) {
  // ブランド不明時のプレースホルダー語・空角括弧を機械的に除去（2026-08-14対応）
  result.title = sanitizeBrandPlaceholder(result.title);

  function finish(title, tooWide) {
    var errs = [];
    if (tooWide) errs.push(TSCA_TITLE_WIDTH_ERROR);
    var bad = tscaFindInvalidAgeLabels(title);
    if (bad.length) errs.push(TSCA_AGE_LABEL_ERROR + '（検出: ' + bad.join(', ') + '）');
    done(title, errs.length ? errs.join('\n') : null);
  }

  tscaTitleFitsWidth(result.title, function(fits) {
    if (fits) { finish(result.title, false); return; }

    // 自動短縮リトライ（1回だけ）
    showMessage(msgEl, 'info', 'タイトルが長いため短縮中…');
    tscaCallAiJson(tscaShortenTitlePrompt(), result.title, function(err, retry) {
      if (err || !retry || !retry.title) {
        // リトライ失敗: 1回目のタイトルのまま超過エラーとして返す
        finish(result.title, true);
        return;
      }
      retry.title = sanitizeBrandPlaceholder(retry.title);
      tscaTitleFitsWidth(retry.title, function(fits2) {
        finish(retry.title, !fits2);
      });
    });
  });
}

/** 商品1件を {title, description} 形式に正規化して返す。
 *  旧データ構造（descriptionのみ）の下書き・stateが残っていても壊れないよう、
 *  タイトルが無い場合は詳細説明の1行目をタイトルに繰り上げ、残りを詳細として扱う。 */
function tscaEffectiveProduct(p) {
  var title = tscaNormalizeTitleText(p && p.title);
  var desc = (p && p.description) ? String(p.description).trim() : '';
  if (!title && desc) {
    var lines = desc.split('\n');
    title = tscaNormalizeTitleText(lines.shift());
    desc = lines.join('\n').trim();
  }
  return { title: title, description: desc };
}

/** 入力欄（#tscaProductTitle / #tscaProductDesc）の内容を商品リストへ確定する。
 *  state.tsca.editingIndex が設定されていれば、その位置を上書きする（編集の確定）。
 *  そうでなければ末尾に新規追加する。両方の入力欄が空の場合は何もしない。
 *  タイトルが空で詳細だけがある場合（旧形式の下書きなど）も内容を失わないよう、
 *  詳細の1行目をタイトルに繰り上げて確定する（tscaEffectiveProductと同じ規則）。
 *  戻り値: 確定した場合は true、入力が空で何もしなかった場合は false。 */
function tscaCommitDraft() {
  var titleEl = document.getElementById('tscaProductTitle');
  var textEl = document.getElementById('tscaProductDesc');
  if (!titleEl || !textEl) return false;
  var product = tscaEffectiveProduct({
    title: titleEl.value,
    description: tscaNormalizeProductText(textEl.value)
  });
  if (!product.title && !product.description) return false;

  var idx = state.tsca.editingIndex;
  if (idx != null && idx >= 0 && idx < state.tsca.products.length) {
    state.tsca.products[idx] = product;
  } else {
    state.tsca.products.push(product);
  }
  state.tsca.editingIndex = null;
  titleEl.value = '';
  textEl.value = '';
  showTscaAiResultBadge(false);
  tscaRenderProductList();
  tscaUpdateAddProductBtnLabel();
  return true;
}

/** 「＋ 商品リストに追加」ボタンのラベルを、新規追加モード／編集モードに応じて切り替える。
 *  編集モード中は「キャンセル」ボタン（tscaCancelEdit）も表示する。 */
function tscaUpdateAddProductBtnLabel() {
  var btn = document.getElementById('tscaAddProductBtn');
  var cancelBtn = document.getElementById('tscaCancelEditBtn');
  var editing = (state.tsca.editingIndex != null);
  if (btn) btn.textContent = editing ? '更新してリストへ反映' : '＋ 商品リストに追加';
  if (cancelBtn) cancelBtn.style.display = editing ? '' : 'none';
}

/** 商品リストUIの再描画。0件の場合は非表示にする（1商品だけの場合の入力の手間を増やさないため）。 */
function tscaRenderProductList() {
  var listEl = document.getElementById('tscaProductList');
  if (!listEl) return;
  var products = state.tsca.products;
  listEl.innerHTML = '';

  if (products.length === 0) {
    listEl.style.display = 'none';
    return;
  }
  listEl.style.display = '';

  products.forEach(function(p, i) {
    var row = document.createElement('div');
    row.className = 'tsca-product-row';
    if (state.tsca.editingIndex === i) row.className += ' tsca-product-row-editing';

    var num = document.createElement('span');
    num.className = 'tsca-product-num';
    num.textContent = (i + 1) + '.';

    var text = document.createElement('span');
    text.className = 'tsca-product-text';
    var ep = tscaEffectiveProduct(p);
    var preview = ep.title + (ep.description ? ' — ' + ep.description.replace(/\s+/g, ' ').trim() : '');
    if (preview.length > 70) preview = preview.substring(0, 70) + '…';
    text.textContent = preview;

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-xs';
    editBtn.textContent = '編集';
    editBtn.addEventListener('click', function() { tscaEditProduct(i); });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-ghost btn-xs tsca-product-del';
    delBtn.textContent = '削除';
    delBtn.addEventListener('click', function() { tscaDeleteProduct(i); });

    row.appendChild(num);
    row.appendChild(text);
    row.appendChild(editBtn);
    row.appendChild(delBtn);
    listEl.appendChild(row);
  });
}

/** 商品リストの1件を編集用に入力欄へ読み込む。編集中でも項目自体はリストに残したままにし、
 *  「更新してリストへ反映」（tscaCommitDraft）を押した時点で初めてその内容を上書きする
 *  （編集中に別の操作へ移っても内容が消えないようにするため、編集開始時にリストから外さない）。
 *  確定は明示的な「更新してリストへ反映」操作のみで行う。既に別項目を編集中、または
 *  未確定の新規下書きがある状態で別項目の「編集」を押した場合も、その内容を黙って商品
 *  リストへ確定はしない（入力欄の中身は新しい編集対象の内容で置き換わる。確定していない
 *  下書き自体はまだリストに存在しないので、消えるのは「保存されていない未確定の入力」の
 *  みで、既存の商品データが上書きされることはない）。 */
function tscaEditProduct(index) {
  var p = state.tsca.products[index];
  if (!p) return;
  var ep = tscaEffectiveProduct(p);
  state.tsca.editingIndex = index;
  document.getElementById('tscaProductTitle').value = ep.title;
  document.getElementById('tscaProductDesc').value = ep.description;
  showTscaAiResultBadge(false);
  tscaRenderProductList();
  tscaUpdateAddProductBtnLabel();
}

/** 編集モードのキャンセル。商品リストの該当項目は編集開始以降一切変更していないため
 *  （更新は明示的な「更新してリストへ反映」でのみ行われる）、リスト側は何もせず、
 *  editingIndexをクリアして入力欄を空に戻すだけでよい。 */
function tscaCancelEdit() {
  state.tsca.editingIndex = null;
  document.getElementById('tscaProductTitle').value = '';
  document.getElementById('tscaProductDesc').value = '';
  showTscaAiResultBadge(false);
  tscaRenderProductList();
  tscaUpdateAddProductBtnLabel();
}

/** 商品リストから1件削除する。編集中の項目を削除した場合は入力欄もクリアする。 */
function tscaDeleteProduct(index) {
  state.tsca.products.splice(index, 1);
  if (state.tsca.editingIndex === index) {
    state.tsca.editingIndex = null;
    document.getElementById('tscaProductTitle').value = '';
    document.getElementById('tscaProductDesc').value = '';
    showTscaAiResultBadge(false);
  } else if (state.tsca.editingIndex != null && state.tsca.editingIndex > index) {
    state.tsca.editingIndex--;
  }
  tscaRenderProductList();
  tscaUpdateAddProductBtnLabel();
}

/** 商品リスト（{title, description}）の様式2ページ目への出力レイアウトを組み立てる。
 *  戻り値: { mode, lines, needsContinuation, errors }
 *   - lines: 様式の1.〜7.に上から順に描画する {text, kind} の配列（最大7要素）。
 *     kind: 'title'（太字）/ 'detail'（通常）/ 'note'（案内文・太字・中央寄せ）/ 'more'（"+ N more items"・通常）。
 *   - needsContinuation: true なら続紙（別紙）に全商品のタイトル＋詳細説明を付ける。
 *   - errors: 1行幅(TSCA_DESC_MAX_WIDTH)に収まらないタイトル等のエラーメッセージ配列。
 *     1件でもあれば呼び出し側でエラー表示して止める（黙って切らない）。
 *  mode の内訳:
 *   - 'single'：商品1件。1行目=タイトル、2行目以降=詳細説明（残り6行に収まる場合）。
 *   - 'single-continuation'：商品1件だが詳細が残り6行に収まらない。2行目に案内文、詳細は続紙へ（エラーにしない）。
 *   - 'titles'：商品2〜7件。各行にタイトル。空き行があれば次の行に案内文。詳細は続紙へ。
 *   - 'overflow'：商品8件以上。1〜6行目=最初の6件のタイトル、7行目="+ N more items ..."。全商品は続紙へ。
 *  font=Helvetica（詳細行・more行の描画/計測用）、boldFont=Helvetica-Bold（タイトル行の描画/計測用）。
 *  タイトルは太字で描画するため、幅チェックも太字で行う。 */
function tscaBuildFormLayout(font, boldFont, products) {
  var rows = TSCA_COORD.descRows.length; // 7
  var errors = [];
  function fits(text, f) {
    return f.widthOfTextAtSize(text, TSCA_FONT_SIZE) <= TSCA_DESC_MAX_WIDTH;
  }

  // 全商品のタイトルを一律で幅チェックする（続紙にしか載らない8件目以降も含む。
  // 後から商品を削除して様式面に繰り上がっても通るよう、基準を統一しておく）。
  products.forEach(function(p, i) {
    var t = p.title || '';
    if (!t) {
      errors.push('商品' + (i + 1) + 'のタイトルが空です。');
    } else if (!fits(t, boldFont)) {
      errors.push('商品' + (i + 1) + 'のタイトルが様式の1行に収まりません（英語で約85文字が上限の目安です）: ' + t);
    }
  });

  var lines = [];
  var needsContinuation = false;
  var mode;

  if (products.length === 1) {
    var p0 = products[0];
    lines.push({ text: p0.title || '', kind: 'title' });
    if (p0.description) {
      var wrap = tscaWrapDescription(font, p0.description, TSCA_DESC_MAX_WIDTH, rows - 1);
      if (wrap.overflow) {
        mode = 'single-continuation';
        lines.push({ text: TSCA_DETAILS_NOTE, kind: 'note' });
        needsContinuation = true;
      } else {
        mode = 'single';
        wrap.lines.forEach(function(t) { lines.push({ text: t, kind: 'detail' }); });
      }
    } else {
      mode = 'single';
    }
  } else if (products.length <= rows) {
    mode = 'titles';
    products.forEach(function(p) { lines.push({ text: p.title || '', kind: 'title' }); });
    var anyDetails = products.some(function(p) { return p.description; });
    if (anyDetails) {
      needsContinuation = true;
      if (lines.length < rows) lines.push({ text: TSCA_DETAILS_NOTE, kind: 'note' }); // 7件ちょうどのときは空き行が無いので省略
    }
  } else {
    mode = 'overflow';
    var visible = rows - 1; // 6
    products.slice(0, visible).forEach(function(p) { lines.push({ text: p.title || '', kind: 'title' }); });
    var moreLine = '+ ' + (products.length - visible) + ' more items (see attached product list)';
    if (!fits(moreLine, font)) {
      errors.push('"' + moreLine + '" が様式の1行に収まりません。');
    }
    lines.push({ text: moreLine, kind: 'more' });
    needsContinuation = true;
  }

  return { mode: mode, lines: lines, needsContinuation: needsContinuation, errors: errors };
}

/** 様式2ページ目の商品欄（1.〜7.）に layout.lines を描画する。
 *  - 書き込みがある行だけ、印字済み下線の右端(TSCA_DESC_PRINTED_END_X)から
 *    TSCA_DESC_LINE_END_X まで下線を延長する。チェックマークと同じ drawLine による
 *    水平線で、y位置・太さは印字下線のインクをラスタ実測した値に合わせる
 *    （TSCA_DESC_LINE_Y_OFFSET / TSCA_DESC_LINE_THICKNESS）。
 *    未使用の行は様式の印字下線がそのまま残るため延長しない（様式の見た目を変えない）。
 *  - kind='title' は太字、'note' は太字＋行全幅に対して中央寄せ、その他は通常フォント。 */
function tscaDrawFormProductLines(page, helv, helvBold, layout) {
  var black = PDFLib.rgb(0, 0, 0);
  layout.lines.forEach(function(entry, i) {
    var coord = TSCA_COORD.descRows[i];
    if (!coord || !entry.text) return;

    // 下線の延長（書き込みがある行のみ）。印字下線と僅かに重ねて隙間を防ぐ。
    var lineY = coord.y - TSCA_DESC_LINE_Y_OFFSET;
    page.drawLine({
      start: { x: TSCA_DESC_PRINTED_END_X - 0.6, y: lineY },
      end:   { x: TSCA_DESC_LINE_END_X, y: lineY },
      thickness: TSCA_DESC_LINE_THICKNESS,
      color: black
    });

    if (entry.kind === 'note') {
      var w = helvBold.widthOfTextAtSize(entry.text, TSCA_FONT_SIZE);
      var cx = coord.x + ((TSCA_DESC_LINE_END_X - coord.x) - w) / 2;
      page.drawText(entry.text, { x: cx, y: coord.y, size: TSCA_FONT_SIZE, font: helvBold, color: black });
    } else {
      var f = (entry.kind === 'title') ? helvBold : helv;
      page.drawText(entry.text, { x: coord.x, y: coord.y, size: TSCA_FONT_SIZE, font: f, color: black });
    }
  });
}

/** 下部フィールド1つが指定幅に収まる最大フォントサイズ(pt)を返す。
 *  TSCA_FONT_SIZE(10pt)から0.5pt刻みでTSCA_MIN_FONT_SIZE(7pt)まで縮小して試す。
 *  最小サイズでも収まらない場合は null を返す（呼び出し側でエラー扱いにする）。 */
function tscaFitFontSize(font, text, maxWidth) {
  if (!text) return TSCA_FONT_SIZE;
  for (var size = TSCA_FONT_SIZE; size >= TSCA_MIN_FONT_SIZE - 0.001; size -= 0.5) {
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return size;
  }
  return null;
}

/** 記入フォーム → 確認画面。
 *  下部フィールド（会社情報・Certifier情報）が様式の欄の幅に収まるか、
 *  商品説明（1件なら7行、複数件ならレイアウト判定）が収まるかを確認してから進む。 */
function tscaGoToConfirm() {
  var waybill = document.getElementById('tscaWaybill').value.replace(/[^0-9]/g, '');
  // Waybill番号は任意入力。入力されている場合のみ12桁の数字であることを検証する。
  if (waybill.length !== 0 && waybill.length !== 12) {
    alert('Waybill番号は12桁の数字で入力してください（現在 ' + waybill.length + '桁）。未入力のままでも進められます。');
    return;
  }
  document.getElementById('tscaWaybill').value = waybill;

  var certType = document.getElementById('tscaCertPositive').checked ? 'positive' : 'negative';

  var f = {
    date:            document.getElementById('tscaDate').value.trim(),
    waybill:         waybill,
    certType:        certType,
    certifierName:   document.getElementById('tscaCertifierName').value.trim(),
    certifierPhone:  document.getElementById('tscaCertifierPhone').value.trim(),
    certifierEmail:  document.getElementById('tscaCertifierEmail').value.trim(),
    companyName:     document.getElementById('tscaCompanyName').value.trim(),
    companyAddress:  document.getElementById('tscaCompanyAddress').value.trim(),
    certifierTitle:  document.getElementById('tscaCertifierTitle').value.trim()
  };

  if (!f.certifierName) {
    alert('Certifier name を入力してください。');
    return;
  }

  // 入力欄に残っている下書きを商品リストへ確定してから、商品が1件以上あるか確認する
  tscaCommitDraft();
  if (state.tsca.products.length === 0) {
    alert('商品の通関用タイトル（または詳細説明）を入力してください。');
    return;
  }
  // 旧形式（descriptionのみ）のstateが残っていても壊れないよう、ここで正規化する
  f.products = state.tsca.products.map(tscaEffectiveProduct);

  // 年齢表記の機械検査（確認画面へ進む前の最終ゲート）。
  // AI生成・手入力・編集後のどの経路でも、確定済み商品リストの全タイトルをここで検査する。
  // 13/15以外の年齢表記が1つでもあれば進めない（黙って書き換え・削除はしない）。
  var ageErrors = [];
  f.products.forEach(function(p, i) {
    var bad = tscaFindInvalidAgeLabels(p.title);
    if (bad.length) {
      ageErrors.push('商品' + (i + 1) + ': 「' + bad.join('」「') + '」 — ' + p.title);
    }
  });
  if (ageErrors.length) {
    alert(TSCA_AGE_LABEL_ERROR + '。\n\n' + ageErrors.join('\n'));
    return;
  }

  if (typeof PDFLib === 'undefined') {
    alert('PDF処理ライブラリの読み込みに失敗しました。拡張機能を再読み込みしてください。');
    return;
  }

  PDFLib.PDFDocument.create().then(function(tmpDoc) {
    return Promise.all([
      tmpDoc.embedFont(PDFLib.StandardFonts.Helvetica),
      tmpDoc.embedFont(PDFLib.StandardFonts.HelveticaOblique),
      tmpDoc.embedFont(PDFLib.StandardFonts.HelveticaBold)
    ]);
  }).then(function(fonts) {
    var helv = fonts[0], helvOblique = fonts[1], helvBold = fonts[2];

    // 1) 下部フィールド（会社情報・Certifier情報）の幅チェック
    var fieldChecks = [
      ['Company name', f.companyName, TSCA_FIELD_WIDTH.companyName, helv],
      ['Company address', f.companyAddress, TSCA_FIELD_WIDTH.companyAddress, helv],
      ['Certifier name', f.certifierName, TSCA_FIELD_WIDTH.certifierName, helv],
      ['Certifier title', f.certifierTitle, TSCA_FIELD_WIDTH.certifierTitle, helv],
      ['Certifier phone', f.certifierPhone, TSCA_FIELD_WIDTH.certifierPhone, helv],
      ['Certifier email', f.certifierEmail, TSCA_FIELD_WIDTH.certifierEmail, helv]
    ];
    var tooLong = fieldChecks.filter(function(c) {
      return c[1] && tscaFitFontSize(c[3], c[1], c[2]) == null;
    }).map(function(c) { return c[0]; });
    if (tooLong.length) {
      alert('以下の項目が長すぎて様式の欄に収まりません。短くしてください。\n\n' + tooLong.join('\n'));
      return;
    }

    // 2) 商品レイアウトの判定・チェック（タイトルが様式の1行幅に収まらない場合は
    //    ここでエラー表示して止める。黙って切らない。詳細説明が収まらない場合は
    //    エラーではなく続紙（別紙）に自動的に切り替わる）
    var layout = tscaBuildFormLayout(helv, helvBold, f.products);
    if (layout.errors.length) {
      alert('以下の内容が様式の1行に収まりません。短くしてください。\n\n' + layout.errors.join('\n'));
      return;
    }
    f.layoutMode = layout.mode;
    f.needsContinuation = layout.needsContinuation;

    tscaProceedToConfirm(f);
  }).catch(function(err) {
    console.error('TSCA form validation error', err);
    alert('入力内容のチェックに失敗しました: ' + (err && err.message ? err.message : String(err)));
  });
}

/** 各種チェック通過後、確認画面を構築して表示する。商品リスト全件を表示する。 */
function tscaProceedToConfirm(f) {
  state.tsca.form = f;

  var rows = [
    ['Date', f.date || '(未入力)'],
    ['Waybill番号', f.waybill || '（未入力・後で手書き）'],
    ['証明区分', f.certType === 'positive' ? 'Positive Certification' : 'Negative Certification'],
    ['Certifier name', f.certifierName],
    ['Certifier phone', f.certifierPhone || '(未入力)'],
    ['Certifier email', f.certifierEmail || '(未入力)']
  ];

  var multi = f.products.length > 1;
  var descLabel = multi ? ('商品（' + f.products.length + '件）') : '商品';
  var descValue = f.products.map(function(p, i) {
    var head = (multi ? (i + 1) + '. ' : '') + p.title;
    return p.description ? (head + '\n' + p.description) : head;
  }).join('\n\n');
  rows.push([descLabel, descValue]);

  var rowsCount = TSCA_COORD.descRows.length;
  var layoutNote = '';
  if (f.layoutMode === 'single') {
    layoutNote = '様式の1行目に通関用タイトル、2行目以降に詳細説明を記載します。';
  } else if (f.layoutMode === 'single-continuation') {
    layoutNote = '詳細説明が様式の残り' + (rowsCount - 1) + '行に収まらないため、様式にはタイトルと「' +
      TSCA_DETAILS_NOTE + '」を記載し、詳細説明は続紙（別紙）に記載します。';
  } else if (f.layoutMode === 'titles') {
    layoutNote = '様式の各行に各商品の通関用タイトルを記載し、' +
      (f.needsContinuation
        ? '全商品のタイトルと詳細説明を続紙（別紙）に記載します' +
          (f.products.length >= rowsCount
            ? '（様式に空き行が無いため「' + TSCA_DETAILS_NOTE + '」の行は省略されます）。'
            : '（空き行に「' + TSCA_DETAILS_NOTE + '」を記載します）。')
        : '詳細説明の入力が無いため続紙は付きません。');
  } else if (f.layoutMode === 'overflow') {
    layoutNote = '商品が' + f.products.length + '件（8件以上）のため、様式には最初の' + (rowsCount - 1) +
      '件のタイトルと「+ ' + (f.products.length - (rowsCount - 1)) + ' more items (see attached product list)」を記載し、' +
      '全商品のタイトルと詳細説明を続紙（別紙）に記載します。';
  }
  if (layoutNote) rows.push(['出力形式', layoutNote]);

  rows.push(['Company name', f.companyName || '(未入力・任意)']);
  rows.push(['Company address', f.companyAddress || '(未入力・任意)']);
  rows.push(['Certifier title', f.certifierTitle || '(未入力・任意)']);

  var table = document.getElementById('tscaConfirmTable');
  table.innerHTML = '';
  rows.forEach(function(r) {
    var tr = document.createElement('tr');
    var tdL = document.createElement('td');
    tdL.className = 'tsca-confirm-label';
    tdL.textContent = r[0];
    var tdV = document.createElement('td');
    tdV.className = 'tsca-confirm-value';
    tdV.textContent = r[1];
    tr.appendChild(tdL);
    tr.appendChild(tdV);
    table.appendChild(tr);
  });

  var checkEl = document.getElementById('tscaConfirmCheck');
  checkEl.checked = false;
  document.getElementById('tscaGenerateBtn').disabled = true;

  showTscaSub('tscaSubConfirm');
}

/** Helveticaフォントで商品説明を欄の幅に収まるよう複数行に折り返す（最大7行＝様式の1.〜7.）。
 *  明示的な改行(\n)は尊重する: まず\nで分割し、各セグメントを幅で折り返す
 *  （Materials:の箇条書きが様式の1行ずつに載るようにする）。空行はスキップ。
 *  幅チェックを最後まで行い、maxLinesに収まらない場合も行を切り捨てたり結合したりせず、
 *  overflow: true と実際の行数(lineCount)を添えて返す。呼び出し側で必ずoverflowを確認すること。
 *  スペースを含まない1語がmaxWidthを超える場合は、その語を文字単位で分割して折り返す
 *  （連結した型番・URL等でも必ず幅チェックを通す）。 */
function tscaWrapDescription(font, text, maxWidth, maxLines) {
  var lines = [];

  (text || '').split('\n').forEach(function(segment) {
    var words = segment.split(' ').filter(function(w) { return w; });
    if (words.length === 0) return; // 空行は様式の行を消費させない
    var current = '';

    function splitLongWord(word) {
      // 1語だけでmaxWidthを超える場合、文字単位で分割して行に積む
      var chunk = current;
      for (var i = 0; i < word.length; i++) {
        var ch = word.charAt(i);
        var test = chunk + ch;
        if (font.widthOfTextAtSize(test, TSCA_FONT_SIZE) > maxWidth && chunk) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = test;
        }
      }
      current = chunk;
    }

    words.forEach(function(w) {
      var test = current ? (current + ' ' + w) : w;
      var width = font.widthOfTextAtSize(test, TSCA_FONT_SIZE);
      if (width <= maxWidth) {
        current = test;
        return;
      }
      // testが幅超過。まず現在行を確定し、wordだけで幅に収まるか再確認する。
      if (current) {
        lines.push(current);
        current = '';
      }
      if (font.widthOfTextAtSize(w, TSCA_FONT_SIZE) > maxWidth) {
        splitLongWord(w);
      } else {
        current = w;
      }
    });
    if (current) lines.push(current);
  });

  if (lines.length === 0) lines = [''];
  return { lines: lines, lineCount: lines.length, overflow: lines.length > maxLines };
}

/** 続紙（別紙）ページ群を outDoc に追加し、全商品を「番号＋タイトル（太字）」＋
 *  その下に詳細説明（改行保持・折り返し）の形式で描画する。
 *  様式（テンプレート）そのものは改変せず、まっさらなレターサイズページを追加する。
 *  1ページに収まらない場合は複数ページに分ける。同じPDFファイル内に追加されるだけで、
 *  出力は最後まで1つのPDFファイルのまま。 */
function tscaDrawContinuationPages(outDoc, helv, helvBold, products, waybill, dateStr) {
  var black = PDFLib.rgb(0, 0, 0);
  var pageWidth = 612, pageHeight = 792;
  var marginLeft = 72, marginRight = 72, marginTop = 72, marginBottom = 72;
  var maxWidth = pageWidth - marginLeft - marginRight;
  var titleSize = 12, headerSize = 10, bodySize = 10, lineHeight = 14;
  var indent = 24; // 番号（"1." 等）ぶんのぶら下げインデント
  var itemMaxWidth = maxWidth - indent;

  var page = null;
  var y = 0;

  function newPage() {
    page = outDoc.addPage([pageWidth, pageHeight]);
    y = pageHeight - marginTop;
    page.drawText('TSCA Certification - Product List (continued)', { x: marginLeft, y: y, size: titleSize, font: helvBold, color: black });
    y -= titleSize + 6;
    var refLine = waybill ? ('Waybill: ' + waybill) : ('Date: ' + (dateStr || ''));
    page.drawText(refLine, { x: marginLeft, y: y, size: headerSize, font: helv, color: black });
    y -= headerSize + 14;
  }

  newPage();

  products.forEach(function(p, idx) {
    var label = (idx + 1) + '.';
    var titleWrap = tscaWrapDescription(helvBold, p.title || '', itemMaxWidth, Number.MAX_SAFE_INTEGER);
    titleWrap.lines.forEach(function(line, li) {
      if (y < marginBottom + lineHeight) newPage();
      if (li === 0) page.drawText(label, { x: marginLeft, y: y, size: bodySize, font: helvBold, color: black });
      page.drawText(line, { x: marginLeft + indent, y: y, size: bodySize, font: helvBold, color: black });
      y -= lineHeight;
    });
    if (p.description) {
      var descWrap = tscaWrapDescription(helv, p.description, itemMaxWidth, Number.MAX_SAFE_INTEGER);
      descWrap.lines.forEach(function(line) {
        if (y < marginBottom + lineHeight) newPage();
        page.drawText(line, { x: marginLeft + indent, y: y, size: bodySize, font: helv, color: black });
        y -= lineHeight;
      });
    }
    y -= 6; // 商品間の余白
  });
}

/** PDF生成本体。AcroFormは使わず、Helveticaテキストとチェックマークのポリラインを
 *  様式PDFの2ページ目に直接描画してフラット化する。 */
function tscaGeneratePdf() {
  var btn = document.getElementById('tscaGenerateBtn');
  var f = state.tsca.form;
  if (!f) { alert('入力内容が見つかりません。フォームからやり直してください。'); return; }
  if (typeof PDFLib === 'undefined') {
    alert('PDF処理ライブラリの読み込みに失敗しました。拡張機能を再読み込みしてください。');
    return;
  }

  btn.disabled = true;
  btn.textContent = '生成中…';

  tscaGetTemplateBytes(function(templateBytes, err) {
    if (!templateBytes) {
      alert('様式PDFの読み込みに失敗しました: ' + (err && err.message ? err.message : String(err || '')));
      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
      return;
    }

    PDFLib.PDFDocument.load(templateBytes).then(function(templateDoc) {
      var pageCount = templateDoc.getPageCount();
      var pageIndex = (pageCount > TSCA_TEMPLATE_PAGE_INDEX) ? TSCA_TEMPLATE_PAGE_INDEX : (pageCount - 1);

      return PDFLib.PDFDocument.create().then(function(outDoc) {
        return outDoc.copyPages(templateDoc, [pageIndex]).then(function(copiedPages) {
          outDoc.addPage(copiedPages[0]);
          // 様式由来のAcroFormウィジェット注釈のみ除去してフラット化する。
          // ウィジェット注釈はページ内容の上に描画されるため、白背景(/MK /BG [1 1 1])の
          // チェックボックスウィジェットが残っていると、焼き付けたチェックマークが
          // 隠れて見えなくなる（11/2025版様式で実測）。
          // ハイライト等ウィジェット以外の注釈は様式の見た目の一部なので残す。
          (function removeWidgetAnnots(pageNode) {
            var annotsName = PDFLib.PDFName.of('Annots');
            var annots = pageNode.lookup(annotsName);
            if (!annots || typeof annots.size !== 'function') return;
            var kept = outDoc.context.obj([]);
            for (var ai = 0; ai < annots.size(); ai++) {
              var annotDict = annots.lookup(ai);
              var subtype = annotDict && annotDict.get ? annotDict.get(PDFLib.PDFName.of('Subtype')) : null;
              if (subtype === PDFLib.PDFName.of('Widget')) continue;
              kept.push(annots.get(ai));
            }
            pageNode.set(annotsName, kept);
          })(copiedPages[0].node);
          return Promise.all([
            outDoc.embedFont(PDFLib.StandardFonts.Helvetica),
            outDoc.embedFont(PDFLib.StandardFonts.HelveticaOblique),
            outDoc.embedFont(PDFLib.StandardFonts.HelveticaBold)
          ]).then(function(fonts) {
            var helv = fonts[0];
            var helvOblique = fonts[1];
            var helvBold = fonts[2];
            var page = outDoc.getPage(0);
            var black = PDFLib.rgb(0, 0, 0);

            function draw(text, coord, font) {
              if (!text) return;
              page.drawText(text, { x: coord.x, y: coord.y, size: TSCA_FONT_SIZE, font: font || helv, color: black });
            }

            /** 幅チェック付きの描画。収まらない場合はフォントサイズを段階的に縮小（10pt→最小7pt）する。
             *  blocking!==false のときは最小サイズでも収まらなければエラーを投げてPDF生成を止める。
             *  blocking===false のときは最小サイズで best-effort 描画する（ブロックしない）。 */
            function drawFitted(text, coord, maxWidth, font, fieldLabel, blocking) {
              if (!text) return;
              var size = tscaFitFontSize(font, text, maxWidth);
              if (size == null) {
                if (blocking === false) {
                  size = TSCA_MIN_FONT_SIZE;
                } else {
                  throw new Error((fieldLabel || '入力内容') + 'が長すぎて様式の欄に収まりません。短くしてください。');
                }
              }
              page.drawText(text, { x: coord.x, y: coord.y, size: size, font: font, color: black });
            }

            draw(f.date, TSCA_COORD.date);
            draw(f.waybill, TSCA_COORD.waybill);
            drawFitted(f.companyName,    TSCA_COORD.companyName,    TSCA_FIELD_WIDTH.companyName,    helv, 'Company name');
            drawFitted(f.companyAddress, TSCA_COORD.companyAddress, TSCA_FIELD_WIDTH.companyAddress, helv, 'Company address');
            drawFitted(f.certifierName,  TSCA_COORD.certifierName,  TSCA_FIELD_WIDTH.certifierName,  helv, 'Certifier name');
            drawFitted(f.certifierTitle, TSCA_COORD.certifierTitle, TSCA_FIELD_WIDTH.certifierTitle, helv, 'Certifier title');
            drawFitted(f.certifierPhone, TSCA_COORD.certifierPhone, TSCA_FIELD_WIDTH.certifierPhone, helv, 'Certifier phone');
            drawFitted(f.certifierEmail, TSCA_COORD.certifierEmail, TSCA_FIELD_WIDTH.certifierEmail, helv, 'Certifier email');
            // signatureはCertifier nameと同じ文字列を使う。Certifier name自体は既に幅チェック済みで、
            // signature欄の方が幅に余裕があるため通常はそのまま収まるが、念のためbest-effortで縮小する
            // （spec上はsignatureを明示的なブロッキング対象にしていないため、ここではブロックしない）。
            drawFitted(f.certifierName, TSCA_COORD.signature, TSCA_FIELD_WIDTH.signature, helvOblique, 'Certifier signature', false);

            // 商品欄: 確認画面前と同じレイアウト判定を再実行し、収まらないタイトルが
            // あればここでもエラーにして止める（黙って切らない）。
            var layout = tscaBuildFormLayout(helv, helvBold, f.products);
            if (layout.errors.length) {
              throw new Error('様式の1行に収まらない内容があります。フォームに戻って短くしてください。\n' + layout.errors.join('\n'));
            }
            tscaDrawFormProductLines(page, helv, helvBold, layout);
            if (layout.needsContinuation) {
              tscaDrawContinuationPages(outDoc, helv, helvBold, f.products, f.waybill, f.date);
            }

            var box = TSCA_CHECKBOX[f.certType === 'positive' ? 'positive' : 'negative'];
            var pts = TSCA_CHECK_OFFSETS.map(function(o) {
              return { x: box.x0 + o.dx, y: box.y0 + o.dy };
            });
            page.drawLine({ start: pts[0], end: pts[1], thickness: 1.6, color: black });
            page.drawLine({ start: pts[1], end: pts[2], thickness: 1.6, color: black });

            return outDoc.save();
          });
        });
      });
    }).then(function(bytes) {
      var blob = new Blob([bytes], { type: 'application/pdf' });
      var url = URL.createObjectURL(blob);
      var filename = f.waybill
        ? ('TSCA_' + f.waybill + '.pdf')
        : ('TSCA_' + tscaFormatDateYYYYMMDD(new Date()) + '.pdf');
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function() { URL.revokeObjectURL(url); }, 4000);

      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
      document.getElementById('tscaDoneMsg').textContent = filename + ' をダウンロードしました。';
      // ダウンロード成功。この状態で「ホームへ」を選んだ場合はフォームを完全クリアする
      // （前回の商品リスト・Waybill等が次回に残らないようにする）。
      // 作業途中（PDF未生成）の「ホームへ」は従来どおり入力保持（M-1対策は不変）。
      state.tsca.completed = true;
      showTscaSub('tscaSubDone');
    }).catch(function(err) {
      console.error('TSCA PDF generation error', err);
      alert('PDFの生成に失敗しました: ' + (err && err.message ? err.message : String(err)));
      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
    });
  });
}

/** TSCA機能を初期状態に戻してホームへ */
function tscaStartOver() {
  state.tsca.form = null;
  state.tsca.products = [];
  state.tsca.editingIndex = null;
  // 完了フラグも解除する（残したままだと、この後に新規作成した内容が
  // 「ホームへ」で誤ってクリアされてしまうため）。
  state.tsca.completed = false;
  showSection('sectionHome');
}

/** PDFダウンロード完了後に「ホームへ」を選んだときの完全クリア。
 *  商品リスト・下書き・Waybill・証明区分・確認チェックを初期状態に戻す。
 *  日付・Certifier・会社情報の各欄は、次回 tscaEnterForm() が
 *  isFreshStart（商品0件・下書き空）と判定して従来どおり設定から再ロード・
 *  再初期化するため、ここでは触らない（従来の新規開始時の初期化と同じ扱い）。 */
function tscaClearAfterComplete() {
  state.tsca.form = null;
  state.tsca.products = [];
  state.tsca.editingIndex = null;
  state.tsca.completed = false;

  var titleEl = document.getElementById('tscaProductTitle');
  if (titleEl) titleEl.value = '';
  var descEl = document.getElementById('tscaProductDesc');
  if (descEl) descEl.value = '';
  var waybillEl = document.getElementById('tscaWaybill');
  if (waybillEl) waybillEl.value = '';
  var negEl = document.getElementById('tscaCertNegative');
  if (negEl) negEl.checked = true;
  var posEl = document.getElementById('tscaCertPositive');
  if (posEl) posEl.checked = false;
  var checkEl = document.getElementById('tscaConfirmCheck');
  if (checkEl) checkEl.checked = false;
  var genBtn = document.getElementById('tscaGenerateBtn');
  if (genBtn) genBtn.disabled = true;
}

// -------------------------------------------------------
// TSCA証明書機能: イベント登録
// -------------------------------------------------------
window.addEventListener('load', function() {
  document.getElementById('tscaManualLink').addEventListener('click', function() {
    // v1.7.1: 直接openTscaSection()を呼ばず、まず様式選択画面（TSCA／CPSC Goods Not
    // Registered）を経由する。TSCA様式を選んだ場合はformChoice機能側でopenTscaSection()を
    // 呼ぶ（このopenTscaSection()自体は無変更）。
    // 下書き（#tscaProductDesc）は自動確定しない。確定は「＋商品リストに追加」
    // 「確認画面へ進む」「AI追加の直前」の明示操作のみで行う（黙って商品リストに
    // 確定され、次回セッションへ持ち越されるのを防ぐため）。下書きの内容はテキスト
    // エリアにそのまま残る。
    openFormChoice('manual');
  });
  document.getElementById('backFromTsca').addEventListener('click', function() {
    // 同上。「戻る」でも下書きは確定しない（テキストエリアに残したまま、消しも
    // 確定もしない）。
    // ただし PDFダウンロード完了後（state.tsca.completed）に「ホームへ」を選んだ
    // 場合だけは、前回値が次回に残らないようフォームを完全クリアする。
    // 作業途中（PDF未生成、またはPDF生成後に編集を再開してフラグが解除された状態）は
    // 従来どおり入力保持。
    if (state.tsca.completed) tscaClearAfterComplete();
    showSection('sectionHome');
  });
  var tscaSettingsHintLink = document.getElementById('tscaSettingsHintLink');
  if (tscaSettingsHintLink) {
    tscaSettingsHintLink.addEventListener('click', function() {
      showSection('sectionSettings');
    });
  }

  document.getElementById('tscaFileInput').addEventListener('change', function(e) {
    var file = e.target.files && e.target.files[0];
    tscaHandleFileSelect(file);
  });
  document.getElementById('tscaResetTemplateBtn').addEventListener('click', tscaResetTemplate);

  document.getElementById('tscaWaybill').addEventListener('input', function() {
    this.value = this.value.replace(/[^0-9]/g, '').slice(0, 12);
  });

  document.getElementById('tscaAiDescBtn').addEventListener('click', tscaGenerateDescription);
  document.getElementById('tscaAddProductBtn').addEventListener('click', function() {
    var msgEl = document.getElementById('tscaAiMsg');
    var committed = tscaCommitDraft();
    if (!committed) {
      showMessage(msgEl, 'error', '通関用タイトル（または詳細説明）を入力してから追加してください。');
      return;
    }
    msgEl.style.display = 'none';
  });
  var tscaCancelEditBtn = document.getElementById('tscaCancelEditBtn');
  if (tscaCancelEditBtn) tscaCancelEditBtn.addEventListener('click', tscaCancelEdit);
  document.getElementById('tscaAiFromPageBtn').addEventListener('click', function() {
    // 第3引数 false: 既にフォーム表示中なので画面遷移（openTscaSection）を行わない。
    // openTscaSection → tscaEnterForm は「商品0件・下書き空」のとき入力済みの
    // Waybill・証明区分・Certifier欄を初期値でリセットしてしまうため（B-2対策）。
    runTscaAiFromPageFlow(this, document.getElementById('tscaAiMsg'), false);
  });
  document.getElementById('tscaGoToConfirmBtn').addEventListener('click', tscaGoToConfirm);

  document.getElementById('tscaConfirmCheck').addEventListener('change', function() {
    document.getElementById('tscaGenerateBtn').disabled = !this.checked;
  });
  document.getElementById('tscaGenerateBtn').addEventListener('click', tscaGeneratePdf);
  document.getElementById('tscaBackToFormBtn').addEventListener('click', function() {
    showTscaSub('tscaSubForm');
  });

  document.getElementById('tscaStartOverBtn').addEventListener('click', tscaStartOver);

  // フォーム内のどれかの欄を編集した時点でも「PDF完了」フラグを解除する
  // （tscaEnterForm での解除に加えた保険。編集済みの内容が「ホームへ」で
  // 黙ってクリアされる事故を確実に防ぐ）。
  var tscaFormSub = document.getElementById('tscaSubForm');
  if (tscaFormSub) {
    ['input', 'change'].forEach(function(evt) {
      tscaFormSub.addEventListener(evt, function() {
        state.tsca.completed = false;
      });
    });
  }
});

// =========================================================
// Watch Worksheet作成君 機能（WatchWorksheet_Extension からの移植）
// =========================================================
//
// 元ファイル: WatchWorksheet_Extension/panel.js（このファイルとは別拡張機能）
// 移植時の変更点（挙動そのものは変えていない）:
//   - HTML の id はすべて watch_ / watch- プレフィックスに改名（16件の衝突を回避）。
//     関数名の衝突は showSection と startAiFlow の2件のみ:
//       * showSection      … 新規定義せず、上の showSection() の sections 配列に
//                             watch_sectionInput / watch_sectionWizard /
//                             watch_sectionPrint を追加する形で統合。
//       * startAiFlow      … runWatchAiFlow（共通ロジック）+ startWatchAiFlow
//                             （セクション内ボタン用）+ startWatchAiFlowHome
//                             （ホームの緑ボタン用）に分割。TSCA機能の
//                             runTscaAiFromPageFlow と同じ構成。
//     他の関数名・変数名は移植元のまま（衝突なしを確認済み）。
//   - Watch専用の設定画面（会社情報・APIキー入力）は移植していない。
//     APIキーは既存の state.openaiKey（_hsOpenAiKey）を、会社情報は既存の
//     state.company（_hsCompany）を watchGetCompanyConfig() 経由でそのまま流用する
//     （時計用に入れ直す必要はない）。これに伴い、元は
//     chrome.storage.local.get(['companyName','nameAndTitle','email'], ...) という
//     非同期コールバックで会社情報を取得していた箇所（handleCreate /
//     handleDirectCreate / handleDirectToPreview）を、既にロード済みの
//     state.company を同期的に読む形に書き換えている（値の出所が変わるだけで、
//     worksheet.js に渡す config オブジェクトの形は完全に同一）。
//   - 印刷は window.open ではなく chrome.tabs.create を使用（HSコード側の
//     openPrintWindowBtn ハンドラと同じ方式に統一）。保存先ストレージキーも
//     _printPayload ではなく _watchPrintPayload、開くページも print.html では
//     なく print-watch.html（既存 print.html / print.js は完全に無改変）。
//   - worksheet.js（createWatchWorksheetData / parseChatGPTData / normalizeData /
//     calculateValueBreakout 等のロジック）は1バイトも変更せずそのまま追加。
// =========================================================

/** worksheet.js の createWatchWorksheetData / buildDirectData が返したデータ（正規化済み） */
let gData = null;

/** ウィザードで確認・編集されたセルの値（行番号→値の文字列マップ） */
let gCells = {};

/** 全7ブロックを通過したか */
let gAllBlocksDone = false;

/**
 * 複数本（最大5本）まとめて処理するためのリスト。
 * 「＋時計を追加」で確定済みの current watch（gData/gCells）が1件ずつ積まれる。
 * 各要素: { data: <gDataのスナップショット>, cells: <gCellsのスナップショット> }
 * 「現在編集中の1本」は引き続き gData/gCells が保持する（このリストには含めない）。
 */
let gWatchList = [];

/** 登録できる時計の上限本数（current + gWatchList の合計） */
var MAX_WATCHES = 5;

/**
 * 「編集」中の保留状態。editWatchEntry() でリストから取り出した1本を、
 * ウィザードを最後まで終えずに（＝blockDone[7]まで到達せず）中断した場合、
 * この2つを使って元の（未編集の）状態をリストへ安全に戻す。
 *   gEditingListIndex … 編集対象がリストの何番目にあったか（nullなら編集中ではない）
 *   gEditingBackup     … 編集前のオリジナルのスナップショット（half-editedなgData/gCellsではなく、これを戻す）
 * どちらも「編集を最後まで完了した」「新規に別の1本を確定した」「全部リセットした」時点で
 * null に戻す（= もう戻す必要がなくなったことを示す）。
 */
let gEditingListIndex = null;
let gEditingBackup = null;

/** state.company（_hsCompany、既に loadSettings() でロード済み）を
 *  worksheet.js の config 引数の形（companyName/nameAndTitle/email）に変換する。 */
function watchGetCompanyConfig() {
  var c = state.company || {};
  return {
    companyName: c.name || '',
    nameAndTitle: c.nameTitle || '',
    email: c.email || ''
  };
}

// ---------------------------------------------------------
// 入力セクション — タブ切り替え
// ---------------------------------------------------------

function setupInputSection() {
  document.getElementById('watch_tabPaste').addEventListener('click', function () {
    switchInputMode('paste');
  });
  document.getElementById('watch_tabDirect').addEventListener('click', function () {
    switchInputMode('direct');
  });

  var form = document.getElementById('watch_worksheetForm');
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    handleCreate();
  });

  // Ctrl/Cmd + Enter で送信（貼り付けモード時のみ）
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      var inputSection = document.getElementById('watch_sectionInput');
      if (inputSection && inputSection.style.display !== 'none') {
        var modePaste = document.getElementById('watch_modePaste');
        if (modePaste && modePaste.style.display !== 'none') {
          form.dispatchEvent(new Event('submit'));
        }
      }
    }
  });

  // 設定リンク（Watch専用の設定画面は持たず、既存の会社情報設定画面を共用する）
  document.getElementById('watch_openSettingsLink').addEventListener('click', function () {
    showSection('sectionSettings');
  });

  // 直接入力フォームのセットアップ
  setupDirectForm();

  // AI読み取りボタン（セクション内）
  document.getElementById('watch_aiAnalyzeBtn').addEventListener('click', startWatchAiFlow);
}

function switchInputMode(mode) {
  var tabPaste  = document.getElementById('watch_tabPaste');
  var tabDirect = document.getElementById('watch_tabDirect');
  var modePaste = document.getElementById('watch_modePaste');
  var modeDirect = document.getElementById('watch_modeDirect');

  if (mode === 'paste') {
    tabPaste.classList.add('watch-tab-active');
    tabDirect.classList.remove('watch-tab-active');
    tabPaste.setAttribute('aria-selected', 'true');
    tabDirect.setAttribute('aria-selected', 'false');
    modePaste.style.display = '';
    modeDirect.style.display = 'none';
  } else {
    tabPaste.classList.remove('watch-tab-active');
    tabDirect.classList.add('watch-tab-active');
    tabPaste.setAttribute('aria-selected', 'false');
    tabDirect.setAttribute('aria-selected', 'true');
    modePaste.style.display = 'none';
    modeDirect.style.display = '';
  }
}

// ---------------------------------------------------------
// 入力セクション — ChatGPT貼り付けモード
// ---------------------------------------------------------

function handleCreate() {
  var chatgptData = document.getElementById('watch_chatgptData').value.trim();

  if (!chatgptData) {
    showInputMessage('ChatGPTデータを入力してください。', 'error');
    return;
  }
  if (
    !chatgptData.includes('=== WATCH WORKSHEET DATA ===') ||
    !chatgptData.includes('=== END DATA ===')
  ) {
    showInputMessage(
      'ChatGPTデータの形式が正しくありません。\n「=== WATCH WORKSHEET DATA ===」から「=== END DATA ===」までの部分が必要です。',
      'error'
    );
    return;
  }

  setInputLoading(true);
  hideInputMessage();

  var config = watchGetCompanyConfig();
  var result = createWatchWorksheetData('', chatgptData, config);

  setInputLoading(false);

  if (!result.success) {
    showInputMessage(result.message, 'error');
    return;
  }

  // 今から新しい current を作る＝今の current を捨てる操作。
  // それが「編集中」の1本だった場合に備え、オリジナルをリストへ戻してから進む。
  restorePendingEditIfAny();
  if (gWatchList.length >= MAX_WATCHES) {
    // watch_sectionInput にはこの後遷移させない＝あちらのメッセージ欄は誰にも見えない。
    // データ（5本のリスト）を見て操作できる画面（リスト/印刷）へ連れ戻し、そこで案内する。
    renderCurrentWatchPreview();
    renderMultiWatchList();
    showSection('watch_sectionPrint');
    showPrintMessage('時計は最大' + MAX_WATCHES + '本です。リストから削除するとまた追加できます。', 'error');
    return;
  }

  gData = result.data;
  gAllBlocksDone = false;
  gCells = {};

  initWizard(gData);
  showSection('watch_sectionWizard');
}

function setInputLoading(show) {
  var loading = document.getElementById('watch_inputLoading');
  var btn = document.getElementById('watch_createBtn');
  loading.style.display = show ? 'block' : 'none';
  btn.disabled = show;
}

function showInputMessage(text, type) {
  var el = document.getElementById('watch_inputMessage');
  el.textContent = text;
  el.className = 'message ' + type;
  el.style.display = 'block';
  if (type === 'error') {
    setTimeout(function () {
      el.style.display = 'none';
    }, 12000);
  }
}

function hideInputMessage() {
  var el = document.getElementById('watch_inputMessage');
  el.style.display = 'none';
}

// ---------------------------------------------------------
// 直接入力フォーム
// ---------------------------------------------------------

function setupDirectForm() {
  // ムーブメント変更時: Jewels表示制御、バッテリー国自動設定
  document.getElementById('watch_di_movementType').addEventListener('change', function () {
    onDirectMovementChange();
    updateHtsHint();
  });

  // ケース素材変更時: HTSUS候補再計算
  document.getElementById('watch_di_caseMaterial').addEventListener('change', function () {
    updateHtsHint();
  });

  // AI読み取りの不確実フィールド警告（赤枠・点滅・インライン警告）は、
  // ユーザーがそのフィールドに入力・選択した時点で解除する（2026-08-14対応）
  document.getElementById('watch_di_jewelCount').addEventListener('input', function () {
    clearWatchAiFieldWarning('watch_di_jewelCount');
  });
  document.getElementById('watch_di_bandMaterial').addEventListener('change', function () {
    clearWatchAiFieldWarning('watch_di_bandMaterial');
  });

  // 製造国一括セット
  document.getElementById('watch_di_countryMain').addEventListener('change', function () {
    applyMainCountry();
  });

  // HTSUSコードのリアルタイム形式チェック（ドット・ハイフン・空白は自動除去して数字のみに整える）
  document.getElementById('watch_di_htsCode').addEventListener('input', function () {
    var normalized = stripDots(this.value);
    if (normalized !== this.value) {
      this.value = normalized;
    }
    validateHtsFormat(this.value);
  });

  // タイトル自動生成ボタン
  document.getElementById('watch_di_genTitleBtn').addEventListener('click', function () {
    generateDirectTitle();
  });

  // フォームサブミット
  document.getElementById('watch_directForm').addEventListener('submit', function (e) {
    e.preventDefault();
    handleDirectCreate();
  });

  // AI読み取り後の「印刷プレビューへ直接進む」ボタン
  var printDirectBtn = document.getElementById('watch_di_printDirectBtn');
  if (printDirectBtn) {
    printDirectBtn.addEventListener('click', function () {
      handleDirectToPreview();
    });
  }

  // 初期化
  onDirectMovementChange();
  updateHtsHint();
}

/** ムーブメント変更時の副作用 */
function onDirectMovementChange() {
  var mt = document.getElementById('watch_di_movementType').value;
  var isQuartz = (mt === 'Quartz');
  var jewelsGroup = document.getElementById('watch_di_jewelsGroup');
  var jewelsNote = document.getElementById('watch_di_jewelsNote');
  var batterySel = document.getElementById('watch_di_batteryCountry');

  // Jewelsフィールドの表示制御
  if (jewelsGroup) {
    jewelsGroup.style.opacity = isQuartz ? '0.5' : '1';
  }
  if (jewelsNote) {
    jewelsNote.style.display = isQuartz ? 'block' : 'none';
  }

  // バッテリー原産国の自動設定
  if (batterySel) {
    batterySel.value = isQuartz ? 'Japan' : 'N/A';
  }
}

/** 製造国一括セット */
function applyMainCountry() {
  var country = document.getElementById('watch_di_countryMain').value;
  if (!country) return;

  var partSelIds = ['watch_di_movementCountry', 'watch_di_caseCountry', 'watch_di_bandCountry'];
  partSelIds.forEach(function (id) {
    var sel = document.getElementById(id);
    if (sel) sel.value = country;
  });

  // バッテリーはムーブメント種別に依存
  var mt = document.getElementById('watch_di_movementType').value;
  var batterySel = document.getElementById('watch_di_batteryCountry');
  if (batterySel) {
    batterySel.value = (mt === 'Quartz') ? 'Japan' : 'N/A';
  }
}

// ---------------------------------------------------------
// HTSUS候補ロジック（G項）
// ---------------------------------------------------------

/**
 * ムーブメント種別 × ケース素材（貴金属か否か）から候補を提示。
 * ルール5の代表コード3つのみ。網羅的分類はしない。
 * 2026-09-16: 3つの代表コードはWATCH_WORKSHEET_HTS（共通定数）に一本化した。
 * ここでの判定ロジック（クオーツ+貴金属は候補なし、等）自体は変更していない。
 */
function getHtsCandidates(movementType, caseMaterial) {
  var isQuartz     = (movementType === 'Quartz');
  var isPrecious   = (caseMaterial === 'Wholly of Precious Metal');
  var isMechanical = (movementType === 'Automatic' || movementType === 'Manual');

  var movement = isQuartz ? 'quartz' : (isMechanical ? 'mechanical' : null);
  var candidates = [];

  if (movement) {
    var entry = WATCH_WORKSHEET_HTS.filter(function(e) {
      return e.movement === movement && e.preciousCase === isPrecious;
    })[0];
    if (entry) candidates.push({ code: entry.code, desc: entry.desc });
  }

  return candidates;
}

function updateHtsHint() {
  var mt  = document.getElementById('watch_di_movementType').value;
  var cm  = document.getElementById('watch_di_caseMaterial').value;
  var hint = document.getElementById('watch_di_htsHint');
  if (!hint) return;

  var candidates = getHtsCandidates(mt, cm);

  if (candidates.length === 0) {
    hint.textContent = '候補なし: 正しいコードを手入力してください。';
    hint.className = 'watch-hts-hint watch-hts-hint-warn';
    return;
  }

  hint.className = 'watch-hts-hint watch-hts-hint-info';
  hint.innerHTML = '';

  var label = document.createElement('strong');
  label.textContent = '候補コード（参考のみ）: ';
  hint.appendChild(label);

  candidates.forEach(function (c, i) {
    var codeDigits = stripDots(c.code);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'watch-hts-candidate-btn';
    btn.textContent = codeDigits + ' — ' + c.desc;
    btn.addEventListener('click', function () {
      document.getElementById('watch_di_htsCode').value = codeDigits;
      validateHtsFormat(codeDigits);
    });
    hint.appendChild(btn);
    if (i < candidates.length - 1) {
      hint.appendChild(document.createElement('br'));
    }
  });
}

/**
 * 10桁形式チェック: ドット・ハイフン・空白を除去した結果が数字10桁か確認。
 */
function validateHtsFormat(val) {
  var errEl = document.getElementById('watch_di_htsError');
  if (!errEl) return;
  var trimmed = val.trim();
  if (!trimmed) {
    errEl.style.display = 'none';
    return;
  }
  // 形式: ドット・ハイフン・空白を除去した結果が10桁の数字
  var ok = /^\d{10}$/.test(stripDots(trimmed));
  if (!ok) {
    errEl.textContent = '形式が正しくありません。10桁の数字で入力してください（例: 9102215040）';
    errEl.style.display = 'block';
  } else {
    errEl.style.display = 'none';
  }
}

// ---------------------------------------------------------
// タイトル自動生成（D項 — ルール11準拠）
// ---------------------------------------------------------

function generateDirectTitle() {
  var brand    = document.getElementById('watch_di_brand').value.trim();
  var ref      = document.getElementById('watch_di_reference').value.trim();
  var mt       = document.getElementById('watch_di_movementType').value;
  var caseDet  = document.getElementById('watch_di_caseDetail').value.trim();
  var bandMat  = document.getElementById('watch_di_bandMaterial').value;
  var jewels   = parseInt(document.getElementById('watch_di_jewelCount').value || '0', 10);

  if (!brand && !ref) {
    showDirectMessage('タイトル生成にはブランドか型番が必要です。', 'error');
    return;
  }

  if (!caseDet) {
    showDirectMessage('ケース素材（詳細）が未入力です。入力するとタイトルに反映されます。', 'warn');
  }

  var parts = [];

  if (brand) parts.push(brand);
  if (ref)   parts.push(ref);

  // Movement
  parts.push(mt);

  // Jewels: 機械式のみ (数値+J)
  if (mt !== 'Quartz' && jewels > 0) {
    parts.push(jewels + 'J');
  }

  // Case Material (詳細優先)
  if (caseDet) parts.push(caseDet);

  // Band Material
  if (bandMat && bandMat !== 'No Band') {
    parts.push(bandMat + ' Band');
  }

  parts.push('Watch');

  var title = parts.join(' ');

  var styleRefEl = document.getElementById('watch_di_styleRef');
  styleRefEl.value = title;

  var previewEl = document.getElementById('watch_di_titlePreview');
  if (previewEl) {
    previewEl.textContent = '生成済み: ' + title;
    previewEl.style.display = 'block';
  }
}

// ---------------------------------------------------------
// 直接入力 → normalizeData 形式へ変換
// ---------------------------------------------------------

/**
 * 直接入力フォームの値を、normalizeData の出力オブジェクトと同じ形式に組み立てる。
 * worksheet.js の calculateValueBreakout / mapJewelsToDropdown を再利用する。
 */
function buildDirectData(config) {
  var mt       = document.getElementById('watch_di_movementType').value;
  var isQuartz = (mt === 'Quartz');

  var priceRaw = parseFloat(document.getElementById('watch_di_price').value || '0');
  var currency = document.getElementById('watch_di_currency').value || 'USD';
  var jewCount = parseInt(document.getElementById('watch_di_jewelCount').value || '0', 10);

  var styleRef = document.getElementById('watch_di_styleRef').value.trim();
  var htsRaw   = document.getElementById('watch_di_htsCode').value.trim();

  // Value Breakout
  var breakout = calculateValueBreakout(priceRaw, mt);

  var data = {
    styleRef:         styleRef,
    totalValue:       priceRaw,
    currency:         currency,
    movementType:     mt,
    displayType:      document.getElementById('watch_di_displayType').value,
    htsCode:          htsRaw.replace(/\./g, ''),   // ドットなし数字列で保持（buildFinalCellsと整合）
    jewels:           isQuartz ? '0 to 1 Jewels' : mapJewelsToDropdown(jewCount),
    jewelCount:       isQuartz ? 0 : jewCount,
    quantity:         parseInt(document.getElementById('watch_di_quantity').value || '1', 10),

    bandMaterial:     document.getElementById('watch_di_bandMaterial').value,
    bandDetail:       document.getElementById('watch_di_bandDetail').value.trim(),
    caseMaterial:     document.getElementById('watch_di_caseMaterial').value,
    caseDetail:       document.getElementById('watch_di_caseDetail').value.trim(),
    backplateMaterial: document.getElementById('watch_di_backplateMaterial').value,
    backplateDetail:  document.getElementById('watch_di_backplateDetail').value.trim(),

    movementCountry:  document.getElementById('watch_di_movementCountry').value,
    caseCountry:      document.getElementById('watch_di_caseCountry').value,
    bandCountry:      document.getElementById('watch_di_bandCountry').value,
    batteryCountry:   document.getElementById('watch_di_batteryCountry').value,
    // backplateCountry はワークシートに項目がないため収集しない

    primaryFunction:  document.getElementById('watch_di_primaryFunction').value,
    otherMaterials:   '',

    movementValue:    breakout.movement,
    caseValue:        breakout.case,
    strapValue:       breakout.strap,
    batteryValue:     breakout.battery,

    companyName:      (config || {}).companyName || '',
    nameAndTitle:     (config || {}).nameAndTitle || '',
    email:            (config || {}).email || '',
    awbNumber:        document.getElementById('watch_di_awb').value.trim()
  };

  // over12mm はウィザードB4（f_over12mm）に直接セットする
  data._over12mm = document.getElementById('watch_di_over12mm').value;

  return data;
}

/**
 * 直接入力フォームの送信処理。
 * バリデーション → buildDirectData → initWizard の順で流す。
 */
function handleDirectCreate() {
  // バリデーション
  var brand   = document.getElementById('watch_di_brand').value.trim();
  var ref     = document.getElementById('watch_di_reference').value.trim();
  var price   = document.getElementById('watch_di_price').value.trim();
  var styleRef = document.getElementById('watch_di_styleRef').value.trim();

  if (!brand && !ref) {
    showDirectMessage('ブランドまたは型番を入力してください。', 'error');
    return;
  }
  if (!price || parseFloat(price) <= 0) {
    showDirectMessage('販売価格を正しく入力してください。', 'error');
    return;
  }
  if (!styleRef) {
    showDirectMessage('Style name/No/Reference が空です。「タイトルを生成」ボタンを押すか手入力してください。', 'error');
    return;
  }

  // HTSUS形式チェック（入力されている場合のみ）
  var htsVal = document.getElementById('watch_di_htsCode').value.trim();
  if (htsVal && !/^\d{10}$/.test(stripDots(htsVal))) {
    showDirectMessage('HTSUSコードの形式が正しくありません。10桁の数字で入力してください（例: 9102215040）', 'error');
    return;
  }

  // 今から新しい current を作る＝今の current を捨てる操作。
  // それが「編集中」の1本だった場合に備え、オリジナルをリストへ戻してから進む。
  restorePendingEditIfAny();
  if (gWatchList.length >= MAX_WATCHES) {
    // watch_sectionInput にはこの後遷移させない＝あちらのメッセージ欄は誰にも見えない。
    // データ（5本のリスト）を見て操作できる画面（リスト/印刷）へ連れ戻し、そこで案内する。
    renderCurrentWatchPreview();
    renderMultiWatchList();
    showSection('watch_sectionPrint');
    showPrintMessage('時計は最大' + MAX_WATCHES + '本です。リストから削除するとまた追加できます。', 'error');
    return;
  }

  var config = watchGetCompanyConfig();
  var data = buildDirectData(config);

  gData = data;
  gAllBlocksDone = false;
  gCells = {};

  initWizard(gData);
  showSection('watch_sectionWizard');
}

/**
 * AI読み取り後の「印刷プレビューへ直接進む」処理。
 * バリデーション → confirm → buildDirectData → buildPreviewAndShow
 */
function handleDirectToPreview() {
  var brand    = document.getElementById('watch_di_brand').value.trim();
  var ref      = document.getElementById('watch_di_reference').value.trim();
  var price    = document.getElementById('watch_di_price').value.trim();
  var styleRef = document.getElementById('watch_di_styleRef').value.trim();
  var htsVal   = document.getElementById('watch_di_htsCode').value.trim();

  if (!brand && !ref) {
    showDirectMessage('ブランドまたは型番を入力してください。', 'error');
    return;
  }
  if (!price || parseFloat(price) <= 0) {
    showDirectMessage('申告価格を入力してください（出品価格と異なる場合は正しい申告価格を入力してください）。', 'error');
    return;
  }
  if (!styleRef) {
    showDirectMessage('Style name/No/Reference が空です。「タイトルを生成」ボタンを押すか手入力してください。', 'error');
    return;
  }
  if (!htsVal) {
    showDirectMessage('HTSUSコードを入力してください。', 'error');
    return;
  }
  if (!/^\d{10}$/.test(stripDots(htsVal))) {
    showDirectMessage('HTSUSコードの形式が正しくありません。10桁の数字で入力してください（例: 9102215040）', 'error');
    return;
  }

  // 今から新しい current を作る＝今の current を捨てる操作。
  // それが「編集中」の1本だった場合に備え、オリジナルをリストへ戻してから進む。
  restorePendingEditIfAny();
  if (gWatchList.length >= MAX_WATCHES) {
    // watch_sectionInput にはこの後遷移させない＝あちらのメッセージ欄は誰にも見えない。
    // データ（5本のリスト）を見て操作できる画面（リスト/印刷）へ連れ戻し、そこで案内する。
    renderCurrentWatchPreview();
    renderMultiWatchList();
    showSection('watch_sectionPrint');
    showPrintMessage('時計は最大' + MAX_WATCHES + '本です。リストから削除するとまた追加できます。', 'error');
    return;
  }

  var currency = document.getElementById('watch_di_currency').value || 'USD';
  var confirmed = window.confirm(
    '印刷プレビューに進む前に、以下をすべて確認しましたか？\n\n' +
    '✅ ブランド・型番\n' +
    '✅ ムーブメント種別・素材\n' +
    '✅ 原産国\n' +
    '✅ HTSUSコード\n' +
    '✅ 申告価格: ' + price + ' ' + currency + '\n\n' +
    '⚠️ 特に価格は出品価格と申告価格が異なる場合があります。\n' +
    '   正しい申告価格が入力されているか必ず確認してください。\n\n' +
    '問題なければ「OK」を押してください。'
  );
  if (!confirmed) return;

  var config = watchGetCompanyConfig();
  var data = buildDirectData(config);
  gData = data;
  gCells = {};
  gAllBlocksDone = true;
  buildPreviewAndShow();
}

function showDirectMessage(text, type) {
  var el = document.getElementById('watch_directInputMessage');
  el.textContent = text;
  el.className = 'message ' + type;
  el.style.display = 'block';
  if (type === 'error' || type === 'warn') {
    setTimeout(function () {
      el.style.display = 'none';
    }, 10000);
  }
}

/**
 * watch_sectionInput 側の showInputMessage/showDirectMessage と同じ表示パターンを、
 * watch_sectionPrint（リスト/印刷画面）向けに提供する。
 * 5本フルの状態で新規作成をブロックし、リスト画面へ強制的に呼び戻すケース
 * （watch_sectionInput はもう表示されていないため、あちらのメッセージ欄は見えない）で使う。
 */
function showPrintMessage(text, type) {
  var el = document.getElementById('watch_printMessage');
  if (!el) return;
  el.textContent = text;
  el.className = 'message ' + type;
  el.style.display = 'block';
  if (type === 'error' || type === 'warn') {
    setTimeout(function () {
      el.style.display = 'none';
    }, 10000);
  }
}

function hidePrintMessage() {
  var el = document.getElementById('watch_printMessage');
  if (el) el.style.display = 'none';
}

// ---------------------------------------------------------
// 確認ウィザード
// ---------------------------------------------------------

/**
 * ウィザード用フィールド定義。
 * blockId: 1〜7
 * fieldId: HTMLのinput id（watch_ プレフィックス）
 * rowNum: スプレッドシート行番号（参考情報・gCells のキー。DOM idではない）
 * getInitial(data): gDataから初期値を取り出す関数
 */
var WIZARD_FIELDS = [
  // Block 1
  { blockId: 1, fieldId: 'watch_f_styleRef',       rowNum: 3,  getInitial: function(d){ return d.styleRef || ''; } },
  { blockId: 1, fieldId: 'watch_f_styleOfWatch',   rowNum: 4,  getInitial: function()  { return 'Wrist'; } },
  { blockId: 1, fieldId: 'watch_f_styleOther',     rowNum: 5,  getInitial: function()  { return ''; } },
  { blockId: 1, fieldId: 'watch_f_quantity',       rowNum: 6,  getInitial: function(d){ return String(d.quantity || 1); } },
  // Block 2
  { blockId: 2, fieldId: 'watch_f_hts1',           rowNum: 7,  getInitial: function(d){ return (d.htsCode || '').replace(/\./g, ''); } },
  { blockId: 2, fieldId: 'watch_f_hts2',           rowNum: 8,  getInitial: function()  { return ''; } },
  { blockId: 2, fieldId: 'watch_f_hts3',           rowNum: 9,  getInitial: function()  { return ''; } },
  { blockId: 2, fieldId: 'watch_f_hts4',           rowNum: 10, getInitial: function()  { return ''; } },
  // Block 3
  { blockId: 3, fieldId: 'watch_f_primaryFunc',    rowNum: 11, getInitial: function(d){
      var known = ['Timekeeping','GPS','Heart Monitor','Wi-Fi','Pedometer'];
      return (d.primaryFunction && known.indexOf(d.primaryFunction) === -1) ? 'Other' : (d.primaryFunction || 'Timekeeping');
    }
  },
  { blockId: 3, fieldId: 'watch_f_primaryFuncOther', rowNum: 12, getInitial: function(d){
      var known = ['Timekeeping','GPS','Heart Monitor','Wi-Fi','Pedometer'];
      return (d.primaryFunction && known.indexOf(d.primaryFunction) === -1) ? d.primaryFunction : '';
    }
  },
  { blockId: 3, fieldId: 'watch_f_powered',        rowNum: 13, getInitial: function(d){
      var mt = String(d.movementType || '').toLowerCase();
      if (mt.indexOf('quartz') !== -1) return 'Electric (Battery)';
      if (mt.indexOf('automatic') !== -1) return 'Automatic Winding (Self Winding)';
      return 'Manual';
    }
  },
  { blockId: 3, fieldId: 'watch_f_batteryOrigin',  rowNum: 14, getInitial: function(d){
      var mt = String(d.movementType || '').toLowerCase();
      return mt.indexOf('quartz') !== -1 ? (d.batteryCountry || 'Japan') : 'N/A';
    }
  },
  // Block 4
  { blockId: 4, fieldId: 'watch_f_movementDisplay', rowNum: 15, getInitial: function(d){
      return (d.movementType || '') + ', ' + (d.displayType || 'Analog');
    }
  },
  { blockId: 4, fieldId: 'watch_f_over12mm',       rowNum: 16, getInitial: function(d){
      // 直接入力モードの場合は _over12mm が入っている
      return d._over12mm || 'No';
    }
  },
  { blockId: 4, fieldId: 'watch_f_jewels',         rowNum: 17, getInitial: function(d){ return String(d.jewelCount || 0); } },
  { blockId: 4, fieldId: 'watch_f_movementOrigin', rowNum: 18, getInitial: function(d){ return d.movementCountry || ''; } },
  // Block 5
  { blockId: 5, fieldId: 'watch_f_bandMaterial',   rowNum: 19, getInitial: function(d){
      var known = ['Textile','Metal','Leather','No Band'];
      return (d.bandMaterial && known.indexOf(d.bandMaterial) === -1) ? 'Other' : (d.bandMaterial || '');
    }
  },
  { blockId: 5, fieldId: 'watch_f_bandLeather',    rowNum: 20, getInitial: function(d){
      return (d.bandMaterial === 'Leather' && d.bandDetail) ? d.bandDetail : '';
    }
  },
  { blockId: 5, fieldId: 'watch_f_bandMetal',      rowNum: 21, getInitial: function(d){
      return (d.bandMaterial === 'Metal' && d.bandDetail) ? d.bandDetail : '';
    }
  },
  { blockId: 5, fieldId: 'watch_f_bandOther',      rowNum: 22, getInitial: function(d){
      var known = ['Textile','Metal','Leather','No Band'];
      return (d.bandMaterial && known.indexOf(d.bandMaterial) === -1) ? d.bandMaterial : '';
    }
  },
  { blockId: 5, fieldId: 'watch_f_bandOrigin',     rowNum: 23, getInitial: function(d){ return d.bandCountry || ''; } },
  { blockId: 5, fieldId: 'watch_f_caseMaterial',   rowNum: 24, getInitial: function(d){
      if (d.caseDetail) {
        var dl = String(d.caseDetail).toLowerCase();
        if (dl.indexOf('plated') !== -1 || dl.indexOf('gold') !== -1 || dl.indexOf('silver') !== -1 || dl.indexOf('precious') !== -1) {
          return d.caseDetail;
        }
        return d.caseDetail + ', ' + (d.caseMaterial || '');
      }
      return d.caseMaterial || '';
    }
  },
  { blockId: 5, fieldId: 'watch_f_caseOther',      rowNum: 25, getInitial: function()  { return ''; } },
  { blockId: 5, fieldId: 'watch_f_caseOrigin',     rowNum: 26, getInitial: function(d){ return d.caseCountry || ''; } },
  { blockId: 5, fieldId: 'watch_f_backplateMaterial', rowNum: 27, getInitial: function(d){
      return d.backplateDetail ? d.backplateDetail : (d.backplateMaterial || '');
    }
  },
  { blockId: 5, fieldId: 'watch_f_backplateOther', rowNum: 28, getInitial: function()  {
      // 直接入力モードでは使用しない（裏蓋原産国はワークシートに項目なし）
      return '';
    }
  },
  // Block 6
  { blockId: 6, fieldId: 'watch_f_movementValue',  rowNum: 30, getInitial: function(d){
      var cur = d.currency || 'USD';
      return d.movementValue ? d.movementValue.toFixed(2) + ' ' + cur : '';
    }
  },
  { blockId: 6, fieldId: 'watch_f_caseValue',      rowNum: 31, getInitial: function(d){
      var cur = d.currency || 'USD';
      return d.caseValue ? d.caseValue.toFixed(2) + ' ' + cur : '';
    }
  },
  { blockId: 6, fieldId: 'watch_f_strapValue',     rowNum: 32, getInitial: function(d){
      var cur = d.currency || 'USD';
      return d.strapValue ? d.strapValue.toFixed(2) + ' ' + cur : '';
    }
  },
  { blockId: 6, fieldId: 'watch_f_batteryValue',   rowNum: 33, getInitial: function(d){
      var cur = d.currency || 'USD';
      return d.batteryValue ? d.batteryValue.toFixed(2) + ' ' + cur : '';
    }
  },
  { blockId: 6, fieldId: 'watch_f_totalValue',     rowNum: 34, getInitial: function(d){
      var cur = d.currency || 'USD';
      return d.totalValue ? d.totalValue.toFixed(2) + ' ' + cur : '';
    }
  },
  // Block 7
  { blockId: 7, fieldId: 'watch_f_awb',            rowNum: 39, getInitial: function(d){ return d.awbNumber || ''; } },
  { blockId: 7, fieldId: 'watch_f_wiz_companyName', rowNum: 36, getInitial: function(d){ return d.companyName || ''; } },
  { blockId: 7, fieldId: 'watch_f_wiz_nameAndTitle', rowNum: 37, getInitial: function(d){ return d.nameAndTitle || ''; } },
  { blockId: 7, fieldId: 'watch_f_wiz_email',      rowNum: 38, getInitial: function(d){ return d.email || ''; } }
];

var TOTAL_BLOCKS = 7;
/** 各ブロックが通過済みかどうかのフラグ */
var blockDone = {};

function initWizard(data) {
  initWizardWithCells(data, null);
}

/**
 * initWizard の拡張版。cells が渡された場合、各フィールドの初期値は
 * 「cells[rowNum] があればそれを優先、なければ f.getInitial(data)」で決める。
 * 複数時計の「編集」機能で、保存済みの gCells 上書き値を失わずに
 * ウィザードへ復元するために使う。cells が null/未指定なら従来の initWizard と完全に同じ挙動。
 */
function initWizardWithCells(data, cells) {
  var overrides = cells || {};

  // 全ブロックのフィールドに初期値を設定（cellsの上書きがあれば優先）
  WIZARD_FIELDS.forEach(function (f) {
    var el = document.getElementById(f.fieldId);
    if (!el) return;
    var override = overrides[f.rowNum];
    el.value = (override !== undefined) ? override : f.getInitial(data);
  });

  // 全ブロックのdone状態をリセット
  for (var i = 1; i <= TOTAL_BLOCKS; i++) blockDone[i] = false;
  gAllBlocksDone = false;
  gCells = {};

  // Block1を表示、他を隠す
  showBlock(1);
  updateProgress();
}

function setupWizardSection() {
  document.getElementById('watch_backToInputFromWizard').addEventListener('click', function () {
    // 中断＝今の current を捨てる操作。もしこれが「編集中」の1本なら、
    // 無言で消してしまわないよう編集前のオリジナルをリストへ戻す。
    restorePendingEditIfAny();
    gData = null;
    showSection('watch_sectionInput');
  });

  // 各ブロックの「次へ」「戻る」ボタン
  document.querySelectorAll('.watch-wiz-next').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var blockId = parseInt(this.getAttribute('data-block'), 10);
      collectBlock(blockId);
      blockDone[blockId] = true;
      updateProgress();
      showBlock(blockId + 1);
    });
  });

  document.querySelectorAll('.watch-wiz-prev').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var blockId = parseInt(this.getAttribute('data-block'), 10);
      collectBlock(blockId);
      showBlock(blockId - 1);
    });
  });

  // 「確認完了」ボタン
  document.getElementById('watch_confirmDoneBtn').addEventListener('click', function () {
    collectBlock(7);
    blockDone[7] = true;
    gAllBlocksDone = true;
    updateProgress();
    // 編集を最後まで完了した＝この1本がそのまま current として確定する。
    // オリジナルへ戻す必要はなくなったので、保留中の編集マーカーだけクリアする
    // （新規作成の完了時もここを通るが、その場合はもともと未設定なので単なるno-op）。
    gEditingListIndex = null;
    gEditingBackup = null;
    buildPreviewAndShow();
  });
}

function showBlock(blockId) {
  for (var i = 1; i <= TOTAL_BLOCKS; i++) {
    var el = document.getElementById('watch_block' + i);
    if (el) el.style.display = (i === blockId) ? '' : 'none';
  }
}

function updateProgress() {
  var doneCount = Object.keys(blockDone).filter(function (k) { return blockDone[k]; }).length;
  var el = document.getElementById('watch_wizardProgress');
  if (el) {
    el.textContent = doneCount + ' / ' + TOTAL_BLOCKS + ' 確認済み';
  }
}

/**
 * 指定ブロックのフィールド値を gCells に収集する。
 */
function collectBlock(blockId) {
  WIZARD_FIELDS.filter(function (f) { return f.blockId === blockId; }).forEach(function (f) {
    var el = document.getElementById(f.fieldId);
    if (el) gCells[f.rowNum] = el.value;
  });
}

// ---------------------------------------------------------
// 印刷セクション
// ---------------------------------------------------------

function setupPrintSection() {
  document.getElementById('watch_backToWizardBtn').addEventListener('click', function () {
    showSection('watch_sectionWizard');
    showBlock(7);
  });

  document.getElementById('watch_backToInputFinalBtn').addEventListener('click', function () {
    // 「最初からやり直す」＝完全リセット。current だけでなく、
    // 積み上げた複数時計リスト（gWatchList）、保留中の編集状態も含めて全部破棄する。
    gData = null;
    gCells = {};
    gAllBlocksDone = false;
    gWatchList = [];
    gEditingListIndex = null;
    gEditingBackup = null;
    resetWatchInputForms();
    renderMultiWatchList();
    showSection('watch_sectionInput');
  });

  document.getElementById('watch_openPrintWindowBtn').addEventListener('click', function () {
    openPrintWindow();
  });

  var addWatchBtn = document.getElementById('watch_addWatchBtn');
  if (addWatchBtn) {
    addWatchBtn.addEventListener('click', function () {
      addCurrentWatchAndContinue();
    });
  }
}

/**
 * ウィザードの gCells を反映した最終39行分のセル値マップを組み立てる（現在編集中の1本＝gData/gCells用）。
 * gData が null（＝現在編集中の1本がない状態。5本フルの状態でリストへ戻された直後など）の場合は
 * 空オブジェクトを返す。呼び出し側で data.xxx への直接アクセスが起きて落ちないようにするための安全弁。
 */
function buildFinalCells() {
  if (!gData) return {};
  return buildFinalCellsFor(gData, gCells);
}

/**
 * buildFinalCells の汎用版。任意の data/cells の組から39行分のセル値マップを組み立てる。
 * 複数時計リスト（gWatchList）内の各エントリーを印刷用に変換する際にも使う。
 */
function buildFinalCellsFor(data, cells) {
  var col = {};
  cells = cells || {};

  col[3]  = data.styleRef || '';
  col[4]  = 'Wrist';
  col[5]  = '';
  col[6]  = String(data.quantity || 1);

  var htsNumeric = (data.htsCode || '').replace(/\./g, '');
  col[7]  = htsNumeric;
  col[8]  = '';
  col[9]  = '';
  col[10] = '';

  var known = ['Timekeeping','GPS','Heart Monitor','Wi-Fi','Pedometer'];
  if (data.primaryFunction && known.indexOf(data.primaryFunction) === -1) {
    col[11] = 'Other';
    col[12] = data.primaryFunction;
  } else {
    col[11] = data.primaryFunction || 'Timekeeping';
    col[12] = '';
  }

  var mt = String(data.movementType || '').toLowerCase();
  if (mt.indexOf('quartz') !== -1)         col[13] = 'Electric (Battery)';
  else if (mt.indexOf('automatic') !== -1) col[13] = 'Automatic Winding (Self Winding)';
  else                                     col[13] = 'Manual';

  col[14] = mt.indexOf('quartz') !== -1 ? (data.batteryCountry || 'Japan') : 'N/A';

  col[15] = (data.movementType || '') + ', ' + (data.displayType || 'Analog');
  col[16] = data._over12mm || 'No';
  col[17] = String(data.jewelCount || 0);
  col[18] = data.movementCountry || '';

  var knownBands = ['Textile','Metal','Leather','No Band'];
  if (data.bandMaterial && knownBands.indexOf(data.bandMaterial) === -1) {
    col[19] = 'Other';
    col[20] = '';
    col[21] = '';
    col[22] = data.bandMaterial;
  } else {
    col[19] = data.bandMaterial || '';
    col[20] = (data.bandMaterial === 'Leather' && data.bandDetail) ? data.bandDetail : '';
    col[21] = (data.bandMaterial === 'Metal' && data.bandDetail) ? data.bandDetail : '';
    col[22] = '';
  }
  col[23] = data.bandCountry || '';

  if (data.caseDetail) {
    var dl = String(data.caseDetail).toLowerCase();
    if (dl.indexOf('plated') !== -1 || dl.indexOf('gold') !== -1 || dl.indexOf('silver') !== -1 || dl.indexOf('precious') !== -1) {
      col[24] = data.caseDetail;
    } else {
      col[24] = data.caseDetail + ', ' + (data.caseMaterial || '');
    }
  } else {
    col[24] = data.caseMaterial || '';
  }
  col[25] = '';
  col[26] = data.caseCountry || '';
  col[27] = data.backplateDetail ? data.backplateDetail : (data.backplateMaterial || '');
  col[28] = '';

  var currency = data.currency || 'USD';
  col[29] = '';
  col[30] = data.movementValue ? data.movementValue.toFixed(2) + ' ' + currency : '';
  col[31] = data.caseValue     ? data.caseValue.toFixed(2)     + ' ' + currency : '';
  col[32] = data.strapValue    ? data.strapValue.toFixed(2)    + ' ' + currency : '';
  col[33] = data.batteryValue  ? data.batteryValue.toFixed(2)  + ' ' + currency : '';
  col[34] = data.totalValue    ? data.totalValue.toFixed(2)    + ' ' + currency : '';

  col[35] = '';
  col[36] = data.companyName  || '';
  col[37] = data.nameAndTitle || '';
  col[38] = data.email        || '';
  col[39] = data.awbNumber    || '';

  // cells の値で上書き（ウィザードで編集した値が最終出力に反映）
  Object.keys(cells).forEach(function (rowNum) {
    col[parseInt(rowNum, 10)] = cells[rowNum];
  });

  return col;
}

/**
 * ラベル定義（Watch Worksheet専用の39行レイアウト）
 */
var ROW_LABELS = [
  'Style name/No/Reference',
  'Style of watch',
  '  If Other, provide type',
  'Quantity',
  'HTSUS Number (if known)',
  'HTSUS Number (if known)',
  'HTSUS Number (if known)',
  'HTSUS Number (if known)',
  'What is the primary function of watch',
  '  If Other, provide primary function',
  'How is the watch powered',
  'Country of Origin of the battery',
  'Movement/ Display type',
  "Is the movement's size over 12mm in thickness and 50mm in width, length, or diameter?",
  'Number of Jewels in Movement',
  'Country of Origin of Movement',
  'Material of Band (Strap)',
  '  If Leather, provide type of animal',
  '  If Metal, provide type of metal',
  '  If Other, provide material',
  'Country of Origin of Band (Strap)',
  'Material of Case',
  '  If Other, provide material',
  'Country of Origin of Case',
  'Material of Backplate',
  '  If Other, provide material',
  'Value Breakout (amount and currency)',
  '  Movement',
  '  Case',
  '  Strap',
  '  Battery',
  '  Total Watch Value',
  '',
  'Company Name',
  'Name and Title',
  'E-mail',
  'AWB Number'
];

var VALUE_BREAKOUT_ROWS = new Set([29,30,31,32,33,34]);
var COMPANY_ROWS        = new Set([36,37,38,39]);

function renderTable(tableEl, col, watchLabel) {
  tableEl.innerHTML = '';

  var trTitle = document.createElement('tr');
  var tdTitle = document.createElement('td');
  tdTitle.colSpan = 2;
  tdTitle.textContent = 'Watch Worksheet';
  tdTitle.className = 'ws-title';
  trTitle.appendChild(tdTitle);
  tableEl.appendChild(trTitle);

  var trHeader = document.createElement('tr');
  var tdHLabel = document.createElement('td');
  tdHLabel.textContent = '';
  tdHLabel.className = 'ws-header';
  var tdHValue = document.createElement('td');
  tdHValue.textContent = watchLabel || 'Watch 1';
  tdHValue.className = 'ws-header';
  trHeader.appendChild(tdHLabel);
  trHeader.appendChild(tdHValue);
  tableEl.appendChild(trHeader);

  ROW_LABELS.forEach(function (label, idx) {
    var rowNum = idx + 3;
    var isSub  = label.indexOf('  ') === 0;
    var isVB   = VALUE_BREAKOUT_ROWS.has(rowNum);
    var isCo   = COMPANY_ROWS.has(rowNum);

    var tr = document.createElement('tr');
    if (isVB) tr.classList.add('watch-value-breakout');
    if (isCo) tr.classList.add('watch-company-row');

    var tdLabel = document.createElement('td');
    tdLabel.textContent = label;
    tdLabel.className   = isSub ? 'ws-label-sub' : 'ws-label';

    var tdValue = document.createElement('td');
    tdValue.textContent = col[rowNum] || '';
    tdValue.className   = 'ws-data';

    tr.appendChild(tdLabel);
    tr.appendChild(tdValue);
    tableEl.appendChild(tr);
  });
}

/**
 * 画面上部の「現在編集中の1本」プレビュー表を描画する。
 * gData がある（＝通常どおり、確認ウィザードを完了した／プレビューへ直接進んだ）場合は
 * 従来どおりの39行テーブルを描画する。
 * gData が null（＝5本フルの状態で編集を中断し、current が無いままリスト画面へ戻された等）の
 * 場合は、直前の（すでに用済みの）内容を残さず、「現在編集中の時計はない」ことが分かる
 * プレースホルダーに差し替える。印刷対象はあくまで gWatchList のみになる。
 */
function renderCurrentWatchPreview() {
  var table = document.getElementById('watch_previewTable');
  if (!table) return;

  if (gData) {
    var col        = buildFinalCells();
    // gWatchList に何本積まれているかで「現在編集中の1本」の通し番号が決まる
    // （リストが空＝1本目の場合は従来どおり常に "Watch 1"）。
    var watchLabel = 'Watch ' + (gWatchList.length + 1);
    renderTable(table, col, watchLabel);
    return;
  }

  table.innerHTML = '';
  var tr = document.createElement('tr');
  var td = document.createElement('td');
  td.colSpan = 2;
  td.className = 'ws-data';
  td.style.textAlign = 'left';
  td.textContent = '現在編集中の時計はありません。下のリストから印刷・編集・削除できます。';
  tr.appendChild(td);
  table.appendChild(tr);
}

function buildPreviewAndShow() {
  renderCurrentWatchPreview();
  renderMultiWatchList();
  hidePrintMessage(); // 前回の（もう関係ない）案内メッセージを残さない
  showSection('watch_sectionPrint');
}

// ---------------------------------------------------------
// 複数時計（最大5本）リスト管理
// ---------------------------------------------------------
// 1本だけ作る通常フローの見た目・挙動は一切変えない。
// 「＋時計を追加」を押したときだけ gWatchList にスナップショットが積まれ、
// 印刷時に現在編集中の1本と合わせて出力される。

/** JSON経由の単純ディープコピー（gData/gCellsはプレーンなオブジェクトのみを持つ前提） */
function cloneWatchState(obj) {
  return obj ? JSON.parse(JSON.stringify(obj)) : obj;
}

/** 現在「印刷対象」になる本数（保存済みリスト + 編集中の1本） */
function effectiveWatchCount() {
  return gWatchList.length + (gData ? 1 : 0);
}

function watchEntryTitle(data) {
  return (data && data.styleRef) ? data.styleRef : '(名称未設定)';
}

function watchEntryValueText(data) {
  if (!data || data.totalValue === undefined || data.totalValue === null || data.totalValue === '') return '';
  var cur = data.currency || 'USD';
  var num = Number(data.totalValue);
  return (isNaN(num) ? data.totalValue : num.toFixed(2)) + ' ' + cur;
}

/**
 * 保存済みリスト（gWatchList）＋現在編集中の1本の状況をプレビュー画面に描画する。
 * buildPreviewAndShow のたびと、追加/編集/削除のたびに呼び出す。
 */
function renderMultiWatchList() {
  var summaryEl = document.getElementById('watch_multiSummary');
  var listEl    = document.getElementById('watch_multiList');
  var noteEl    = document.getElementById('watch_multiNote');
  var addBtn    = document.getElementById('watch_addWatchBtn');
  if (!summaryEl || !listEl || !addBtn) return; // HTML未対応の環境向けガード

  var total = effectiveWatchCount();
  summaryEl.textContent = '登録済み: ' + total + ' / ' + MAX_WATCHES + ' 本';

  listEl.innerHTML = '';
  gWatchList.forEach(function (entry, idx) {
    var row = document.createElement('div');
    row.className = 'watch-multi-row';

    var label = document.createElement('span');
    label.className = 'watch-multi-row-label';
    label.textContent = 'No.' + (idx + 1) + '　' + watchEntryTitle(entry.data) + '　' + watchEntryValueText(entry.data);
    row.appendChild(label);

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-sm';
    editBtn.textContent = '編集';
    editBtn.addEventListener('click', function () { editWatchEntry(idx); });
    row.appendChild(editBtn);

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-ghost btn-sm watch-multi-delete';
    delBtn.textContent = '削除';
    delBtn.addEventListener('click', function () { deleteWatchEntry(idx); });
    row.appendChild(delBtn);

    listEl.appendChild(row);
  });

  if (noteEl) noteEl.style.display = (total >= 2) ? '' : 'none';

  var canAdd = total < MAX_WATCHES;
  addBtn.style.display = canAdd ? '' : 'none';
  addBtn.disabled = !canAdd;
}

/**
 * 「＋時計を追加（最大5本）」ボタン。
 * 通常は、現在編集中の1本（gData/gCells）をリストへスナップショットとして積んでから
 * 次の1本の入力画面へ戻る。
 * gData が null（＝current が無い「リストのみ」の状態。5本フルの状態で編集を中断し
 * ブロックされてこのリスト画面へ戻された直後など）の場合は、積む対象が無いので
 * その部分だけ飛ばし、入力画面へのナビゲーションだけ行う
 * （＝このボタンが唯一の「リストのみの状態から次の1本を作り始める」導線のため、
 *   ここで無言で何もしないと詰みになる）。
 */
function addCurrentWatchAndContinue() {
  if (effectiveWatchCount() >= MAX_WATCHES) return; // ボタンは非表示のはずだが二重ガード

  if (gData) {
    gWatchList.push({ data: cloneWatchState(gData), cells: cloneWatchState(gCells) });
    gData = null;
  }

  gCells = {};
  gAllBlocksDone = false;
  // この時点で current は必ずウィザードを完了済み（confirmDoneBtn or handleDirectToPreview経由）
  // なので、通常は既に null のはず。念のための二重クリア。
  gEditingListIndex = null;
  gEditingBackup = null;

  resetWatchInputForms();
  showSection('watch_sectionInput');
}

/**
 * リスト内の1本を「編集」する。
 * 今 current になっている1本（あれば）はいったんリストへ退避してから、
 * 編集対象をリストから取り出して current にし、ウィザードをBlock1から開き直す。
 * 保存済みの gCells 上書き値は initWizardWithCells で復元し、失わない。
 * 編集し直した1本は、確認ウィザードを7ブロックすべて通過するまでリストへは戻らない
 * （再度「＋時計を追加」した時点、または印刷時に current として合流する）。
 *
 * 編集前のオリジナル（未編集）は gEditingBackup / gEditingListIndex として保持しておく。
 * ウィザードを完了せずに中断された場合、half-edited な状態ではなくこのオリジナルを
 * リストへ戻す（restorePendingEditIfAny 参照）。これをしないと「編集→中断」で
 * その1本が無言で消え、印刷対象から漏れてしまう（申告漏れリスク）。
 */
function editWatchEntry(index) {
  var entry = gWatchList[index];
  if (!entry) return;

  gEditingBackup     = cloneWatchState(entry);
  gEditingListIndex  = index;

  if (gData) {
    gWatchList.push({ data: cloneWatchState(gData), cells: cloneWatchState(gCells) });
  }
  gWatchList.splice(index, 1);

  gData = cloneWatchState(entry.data);
  gCells = {};
  gAllBlocksDone = false;

  initWizardWithCells(gData, entry.cells || {});
  showSection('watch_sectionWizard');
}

/**
 * 「編集」を最後まで完了せずに中断した場合に呼ぶ安全弁。
 * gEditingListIndex が設定されている（＝編集中断が起きうる状態）なら、
 * 編集前のオリジナル（gEditingBackup）を元の位置へ差し戻してから、
 * 保留状態をクリアする。編集中でなければ何もしない（no-op、他のフローに影響なし）。
 *
 * 呼び出しポイント: 「← 最初から」（watch_backToInputFromWizard）、および
 * handleCreate / handleDirectCreate / handleDirectToPreview の先頭
 * （＝いずれも「今の current を捨てて新しい1本を始める」操作のため、
 *   捨てられる current が実は編集中だった場合は必ずここを通る）。
 */
function restorePendingEditIfAny() {
  if (gEditingListIndex === null || gEditingListIndex === undefined) return;

  if (gEditingBackup) {
    gWatchList.splice(gEditingListIndex, 0, gEditingBackup);
  }
  gEditingListIndex = null;
  gEditingBackup = null;

  // プレビュー画面が表示中でなくても呼び出し自体は無害（DOM要素が無ければ内部で早期return）。
  renderMultiWatchList();
}

/** リスト内の1本を「削除」する（確認ダイアログあり。既存コードのwindow.confirmと同じ流儀）。 */
function deleteWatchEntry(index) {
  var entry = gWatchList[index];
  if (!entry) return;

  var label = watchEntryTitle(entry.data);
  var ok = window.confirm('「' + label + '」をリストから削除します。よろしいですか？\nこの操作は取り消せません。');
  if (!ok) return;

  gWatchList.splice(index, 1);
  renderMultiWatchList();
}

/**
 * 「＋時計を追加」で次の1本へ進む際、入力フォーム（貼り付け／直接入力）の内容を
 * 前の時計の値のまま残さないようにクリアする。gData/gCells/ウィザードのリセットとは別に必要。
 */
function resetWatchInputForms() {
  var pasteForm = document.getElementById('watch_worksheetForm');
  if (pasteForm) pasteForm.reset();
  var directForm = document.getElementById('watch_directForm');
  if (directForm) directForm.reset();

  hideInputMessage();
  var directMsg = document.getElementById('watch_directInputMessage');
  if (directMsg) directMsg.style.display = 'none';

  var badge = document.getElementById('watch_aiResultBadge');
  if (badge) badge.style.display = 'none';

  var titlePreview = document.getElementById('watch_di_titlePreview');
  if (titlePreview) { titlePreview.style.display = 'none'; titlePreview.textContent = ''; }

  var printDirectBtn = document.getElementById('watch_di_printDirectBtn');
  if (printDirectBtn) printDirectBtn.style.display = 'none';

  var htsError = document.getElementById('watch_di_htsError');
  if (htsError) htsError.style.display = 'none';

  // ムーブメント種別・ケース素材に連動する副作用（Jewels表示/バッテリー国/HTSUS候補）を再適用
  onDirectMovementChange();
  updateHtsHint();
}

// ---------------------------------------------------------
// 印刷ウィンドウ
// ---------------------------------------------------------
// 元実装は window.open + _printPayload + print.html。
// 本体（HSコード側）の openPrintWindowBtn ハンドラと方式を揃えるため、
// chrome.tabs.create + _watchPrintPayload + print-watch.html に変更している
// （挙動は「印刷用の別タブが開く」という点で同一）。

/**
 * 印刷用ペイロードを組み立てる。
 * 1本のみ（gWatchList が空で current の1本だけ）の場合は、従来どおりフラットな
 * col オブジェクト（{3: ..., 4: ..., ...}）をそのまま返す＝挙動・データ形は完全に不変。
 * 2本以上の場合だけ { multi: true, watches: [col1, col2, ...] } 形式にする。
 */
function buildPrintPayloadObject() {
  var cols = gWatchList.map(function (entry) {
    return buildFinalCellsFor(entry.data, entry.cells);
  });
  if (gData) {
    cols.push(buildFinalCells());
  }

  if (cols.length <= 1) {
    return cols[0] || {};
  }
  return { multi: true, watches: cols };
}

function openPrintWindow() {
  if (effectiveWatchCount() === 0) {
    showPrintMessage('印刷する時計がありません。「＋ 時計を追加」から入力してください。', 'error');
    return;
  }

  var payloadObj = buildPrintPayloadObject();
  var payload    = JSON.stringify(payloadObj);

  chrome.storage.local.set({ _watchPrintPayload: payload }, function () {
    if (chrome.runtime.lastError) {
      var note = document.querySelector('#watch_sectionPrint .print-note');
      if (note) {
        var errSpan = document.createElement('span');
        errSpan.style.color = '#b71c1c';
        errSpan.textContent = ' データ保存エラー: ' + chrome.runtime.lastError.message;
        note.appendChild(errSpan);
      }
      return;
    }
    chrome.tabs.create({ url: chrome.runtime.getURL('print-watch.html') });
  });
}

// ---------------------------------------------------------
// AI入力補助（商品ページ読み取り）
// ---------------------------------------------------------

/**
 * 開いている商品ページをAIで読み取り、時計の直接入力フォームへ自動入力する共通ロジック。
 * btn/msg: 呼び出し元のボタンとメッセージ要素。
 * openSection: true の場合、結果が出た時点で watch_sectionInput を開く
 * （ホームの緑ボタンから呼ばれた場合）。false の場合は既に watch_sectionInput
 * 内にいるので画面遷移しない（TSCA機能の runTscaAiFromPageFlow と同じ構成）。
 */
function runWatchAiFlow(btn, msg, openSection) {
  if (!state.openaiKey) {
    showMessage(msg, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    msg.style.display = '';
    return;
  }

  btn.disabled = true;
  showMessage(msg, 'info', '分析中…');
  msg.style.display = '';

  getWatchPageInfo(function (pageInfo, errReason) {
    if (!pageInfo) {
      btn.disabled = false;
      msg.style.display = 'none';
      if (openSection) showSection('watch_sectionInput');
      var aiMsg1 = document.getElementById('watch_aiAnalyzeMsg');
      showMessage(aiMsg1, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品ページを開いてから試してください。');
      return;
    }
    callOpenAIWatch(pageInfo, function (err, aiData) {
      btn.disabled = false;
      msg.style.display = 'none';
      if (openSection) showSection('watch_sectionInput');
      if (err || !aiData) {
        var aiMsg2 = document.getElementById('watch_aiAnalyzeMsg');
        showMessage(aiMsg2, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー'));
        return;
      }
      fillFromAi(aiData);
    });
  });
}

/** セクション内の「🤖 商品ページをAIで読み取る」ボタン用 */
function startWatchAiFlow() {
  var msg = document.getElementById('watch_aiAnalyzeMsg');
  var btn = document.getElementById('watch_aiAnalyzeBtn');
  runWatchAiFlow(btn, msg, false);
}

/** ホームの緑ボタン「⌚ AIでWatch Worksheetを作成する」用 */
function startWatchAiFlowHome() {
  var msg = document.getElementById('watchAiHomeMsg');
  var btn = document.getElementById('watchAiHomeBtn');
  runWatchAiFlow(btn, msg, true);
}

function getWatchPageInfo(cb) {
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (!tabs || !tabs[0]) { cb(null, 'タブが見つかりません'); return; }
    var tab = tabs[0];
    if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      cb(null, '拡張機能や設定ページでは使えません。商品ページを開いてください'); return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: function () {
        var url = location.href;
        var host = location.hostname;

        function getText(selectors) {
          for (var i = 0; i < selectors.length; i++) {
            var el = document.querySelector(selectors[i]);
            if (el && el.textContent.trim()) return el.textContent.trim().substring(0, 400);
          }
          return '';
        }
        function getMeta(names) {
          for (var i = 0; i < names.length; i++) {
            var el = document.querySelector('meta[property="' + names[i] + '"],meta[name="' + names[i] + '"]');
            if (el && el.getAttribute('content')) return el.getAttribute('content');
          }
          return '';
        }
        // 画像URL抽出（最大max件、httpsのみ）。サムネイルらしきURLは末尾に回して大きい画像を優先
        function getImages(selectors, max) {
          var found = [];
          function pushUrl(raw) {
            if (!raw) return;
            var u = raw.trim();
            if (u.indexOf(',') !== -1 || u.indexOf(' ') !== -1) {
              var candidates = u.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
              if (candidates.length) u = candidates[candidates.length - 1].split(' ')[0];
            }
            if (u.indexOf('//') === 0) u = 'https:' + u;
            if (u.indexOf('https://') !== 0) return;
            if (found.indexOf(u) === -1) found.push(u);
          }
          for (var i = 0; i < selectors.length; i++) {
            var els = document.querySelectorAll(selectors[i]);
            for (var j = 0; j < els.length; j++) {
              var el = els[j];
              pushUrl(el.getAttribute('src') || el.currentSrc || el.getAttribute('data-src') || el.getAttribute('srcset') || el.getAttribute('data-srcset'));
            }
          }
          var big = found.filter(function (u) { return !/thumb|_s\.|small/i.test(u); });
          var small = found.filter(function (u) { return /thumb|_s\.|small/i.test(u); });
          return big.concat(small).slice(0, max);
        }

        // JSON-LD Product schema
        var jsonldProduct = null;
        var scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (var si = 0; si < scripts.length; si++) {
          try {
            var d = JSON.parse(scripts[si].textContent);
            var items = d['@graph'] ? d['@graph'] : (Array.isArray(d) ? d : [d]);
            for (var ii = 0; ii < items.length; ii++) {
              if (items[ii]['@type'] === 'Product') { jsonldProduct = items[ii]; break; }
            }
            if (jsonldProduct) break;
          } catch (e) {}
        }

        var productName = '', brand = '', condition = '', description = '', price = '', currency = '';
        var imageSelectors = [];

        if (host.includes('mercari.com')) {
          productName = getText(['h1[class*="name"]', 'h1[data-testid="name"]', 'p[data-testid="product-name"]', 'h1']);
          description = getText(['[data-testid="description"]', 'p[class*="description"]', '[class*="ItemDescription"]']).substring(0, 300);
          condition   = getText(['[data-testid="condition"]', '[class*="condition"]', 'span[class*="status"]']);
          brand       = getText(['[data-testid="brand"]', '[class*="brand"]']);
          price       = getText(['[data-testid="price"]', '[class*="price"] span', '[class*="ItemPrice"]']).replace(/[^0-9]/g, '');
          currency    = 'JPY';
          imageSelectors = ['[data-testid="image-0"] img', '[data-testid^="image-"] img', 'picture img', 'main img'];
        } else if (host.includes('auctions.yahoo.co.jp') || host.includes('buyee.jp')) {
          productName = getText(['h1[class*="Product__title"]', '.Product__title', 'h1']);
          description = getText(['.ProductExplanation__itemDescription', '.ProductDetail__description', '[class*="description"]']).substring(0, 300);
          condition   = getText(['.ProductDetail__condition', '[class*="condition"]']);
          price       = getText(['.Price__value', '.Auction__price', '.ProductDetail__price', '[class*="price"]']).replace(/[^0-9]/g, '');
          currency    = 'JPY';
          imageSelectors = ['.ProductImage__image img', '#photoImg img', '.itemPhoto img', '#Photos img', 'main img'];
        } else if (host.includes('hardoff.co.jp') || host.includes('bookoff.co.jp')) {
          productName = getText(['h1', '.item-name', '.product-name']);
          description = getText(['.item-detail', '.product-detail', '.description']).substring(0, 300);
          price       = getText(['.price', '.item-price', '[class*="price"]']).replace(/[^0-9]/g, '');
          currency    = 'JPY';
          imageSelectors = ['.item-photo img', '.photo-main img', '.product-image img', 'main img'];
        } else if (host.includes('ebay.com')) {
          productName = getText(['h1#itemTitle', 'h1[itemprop="name"]', 'h1']);
          description = getText(['#viTabs_0_is', '#itemDescriptionURL', '[itemprop="description"]']).substring(0, 300);
          brand       = getText(['[itemprop="brand"]', '[data-testid="x-item-specifics"] [class*="brand"]']);
          condition   = getText(['#condText', '[itemprop="itemCondition"]']);
          price       = getText(['.x-price-primary span', '[itemprop="price"]', '#prcIsum']).replace(/[^0-9.]/g, '');
          currency    = 'USD';
          imageSelectors = ['#icImg', '.ux-image-carousel-item img', '.ux-image-magnify__image img'];
        }

        if (jsonldProduct) {
          if (!productName) productName = jsonldProduct.name || '';
          if (!brand && jsonldProduct.brand) brand = typeof jsonldProduct.brand === 'string' ? jsonldProduct.brand : (jsonldProduct.brand.name || '');
          if (!description && jsonldProduct.description) description = String(jsonldProduct.description).substring(0, 300);
          if (!condition && jsonldProduct.itemCondition) condition = String(jsonldProduct.itemCondition).replace(/https?:\/\/schema\.org\//, '').replace('Condition', '');
        }

        if (!productName) productName = getText(['h1']) || getMeta(['og:title']) || document.title;
        if (!description) description = getMeta(['og:description', 'description']).substring(0, 300);

        // 商品メイン画像URL（最大3枚、https限定）。サイト別セレクタ→JSON-LD image→og:imageの順でフォールバック
        var imageUrls = getImages(imageSelectors, 3);
        if (imageUrls.length < 3 && jsonldProduct && jsonldProduct.image) {
          var jsonldImages = Array.isArray(jsonldProduct.image) ? jsonldProduct.image : [jsonldProduct.image];
          for (var ji = 0; ji < jsonldImages.length && imageUrls.length < 3; ji++) {
            var jUrl = typeof jsonldImages[ji] === 'string' ? jsonldImages[ji] : ((jsonldImages[ji] && jsonldImages[ji].url) || '');
            if (jUrl.indexOf('https://') === 0 && imageUrls.indexOf(jUrl) === -1) imageUrls.push(jUrl);
          }
        }
        if (imageUrls.length < 3) {
          var ogImage = getMeta(['og:image']);
          if (ogImage.indexOf('https://') === 0 && imageUrls.indexOf(ogImage) === -1) imageUrls.push(ogImage);
        }
        imageUrls = imageUrls.slice(0, 3);

        return { url: url, host: host, productName: productName, brand: brand, condition: condition, description: description, price: price, currency: currency, imageUrls: imageUrls };
      }
    }, function (results) {
      if (chrome.runtime.lastError) { cb(null, chrome.runtime.lastError.message); return; }
      if (results && results[0] && results[0].result) {
        cb(results[0].result, null);
      } else {
        cb(null, 'ページ情報を取得できませんでした');
      }
    });
  });
}

function callOpenAIWatch(pageInfo, cb) {
  var lines = ['Product URL: ' + pageInfo.url, 'Product name: ' + (pageInfo.productName || '')];
  if (pageInfo.brand)       lines.push('Brand: ' + pageInfo.brand);
  if (pageInfo.condition)   lines.push('Condition: ' + pageInfo.condition);
  if (pageInfo.description) lines.push('Description: ' + pageInfo.description);
  if (pageInfo.price)       lines.push('Price: ' + pageInfo.price + (pageInfo.currency ? ' ' + pageInfo.currency : ''));

  var userContent = lines.join('\n');

  var systemPrompt = [
    'You are a watch customs expert. Given product information from a Japanese secondhand watch listing, extract watch details.',
    'Return ONLY a JSON object with these exact fields:',
    '  "brand": watch brand name (e.g. "Citizen", "Seiko", "Casio")',
    '  "reference": model number or reference (e.g. "BM8180-03E")',
    '  "movementType": one of exactly: "Quartz", "Automatic", "Manual"',
    '  "jewelCount": positive integer number of jewels if explicitly stated in the text or images (e.g. "23 Jewels", "17石"), otherwise null. Never guess.',
    '  "displayType": one of exactly: "Analog", "Digital", "Analog-Digital"',
    '  "bandMaterial": one of exactly: "Textile", "Metal", "Leather", "No Band", "Unknown"',
    '  "bandDetail": specific band material (e.g. "Stainless Steel", "Leather (Cow)", "Rubber")',
    '  "caseMaterial": one of exactly: "NOT Gold/Silver Plated", "Gold/Silver Plated", "Metal Clad w/Precious Metal", "Wholly of Precious Metal", "Other"',
    '  "caseDetail": specific case base material (e.g. "Stainless Steel", "Titanium", "Brass")',
    '  "backplateMaterial": one of exactly: "Other", "Wholly of Precious Metal"',
    '  "backplateDetail": specific backplate material (e.g. "Stainless Steel", "Titanium")',
    '  "country": country of origin, default "Japan" for Japanese marketplace listings',
    '  "htsus": suggested HTSUS code, 10 digits no dots (e.g. "9102215040"). Use 9102215040 for quartz non-precious-case wristwatch, 9102217010 for mechanical non-precious-case.',
    '  "reason": one sentence in Japanese summarizing what was identified',
    'Set bandMaterial to "Unknown" only when neither the text nor the images make it clear; never guess.',
    'Return ONLY the JSON. No markdown, no explanation.'
  ].join('\n');

  var imageUrls = Array.isArray(pageInfo.imageUrls)
    ? pageInfo.imageUrls.filter(function (u) { return typeof u === 'string' && u.indexOf('https://') === 0; }).slice(0, 3)
    : [];
  var userMessageContent = userContent;
  if (imageUrls.length > 0) {
    userMessageContent = [{ type: 'text', text: userContent }];
    imageUrls.forEach(function (u) {
      userMessageContent.push({ type: 'image_url', image_url: { url: u, detail: 'low' } });
    });
  }

  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.openaiKey },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userMessageContent }],
      max_completion_tokens: 400
    })
  })
  .then(function (r) {
    if (!r.ok) return r.json().then(function (errBody) { throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status)); });
    return r.json();
  })
  .then(function (data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    var match = content.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AIの応答にJSONが含まれていませんでした');
    try { cb(null, JSON.parse(match[0])); } catch (e) { throw new Error('JSONの解析に失敗しました: ' + e.message); }
  })
  .catch(function (e) { cb(e, null); });
}

/** AI読み取り結果が不確実なフィールド（バンド・石数）を強調表示する。
 *  2026-08-14対応: 画面上部のAIバッジ内の警告文だけでは気づかれにくいという実機フィードバック
 *  を受け、対象フィールド自体に赤枠＋ソフトな点滅（.watch-ai-field-warn、panel.css）を付け、
 *  直下にインライン警告div（.watch-ai-inline-warn）を挿入する。上部バッジのサマリ表示はこの
 *  関数とは別に従来どおり残す。同じフィールドに対して複数回呼ばれても、既存のインライン警告
 *  divを使い回すだけで二重に挿入はしない。 */
function setWatchAiFieldWarning(fieldId, message) {
  var field = document.getElementById(fieldId);
  if (!field) return;
  field.classList.add('watch-ai-field-warn');
  var warnEl = document.getElementById(fieldId + '_aiWarn');
  if (!warnEl) {
    warnEl = document.createElement('div');
    warnEl.id = fieldId + '_aiWarn';
    warnEl.className = 'watch-ai-inline-warn';
    field.insertAdjacentElement('afterend', warnEl);
  }
  warnEl.textContent = message;
}

/** setWatchAiFieldWarningで付けた赤枠・点滅・インライン警告divを解除する。
 *  ユーザーがそのフィールドに入力・選択した時（setupDirectFormのinput/changeイベント）と、
 *  再度AI読み取りする直前（fillFromAiの先頭、前回状態のクリア）の両方から呼ばれる。 */
function clearWatchAiFieldWarning(fieldId) {
  var field = document.getElementById(fieldId);
  if (field) field.classList.remove('watch-ai-field-warn');
  var warnEl = document.getElementById(fieldId + '_aiWarn');
  if (warnEl && warnEl.parentNode) warnEl.parentNode.removeChild(warnEl);
}

function fillFromAi(aiData) {
  // 直接入力タブに切り替え
  switchInputMode('direct');

  // 前回のAI読み取りで付いたフィールド警告（赤枠・点滅・インライン警告文）をクリアしてから
  // 今回の判定結果で作り直す（前回の警告が残らないようにする。2026-08-14対応）
  clearWatchAiFieldWarning('watch_di_jewelCount');
  clearWatchAiFieldWarning('watch_di_bandMaterial');

  var bandWarningText  = 'バンドの有無・素材をページから判別できませんでした。商品画像を目で確認し、バンド欄を選択してください。';
  var jewelWarningText = '石数を読み取れませんでした。商品ページを確認して入力してください。';

  // 各フィールドに流し込む
  var set = function (id, val) {
    var el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = val;
  };

  set('watch_di_brand', aiData.brand || '');
  set('watch_di_reference', aiData.reference || '');

  // selectの値は選択肢に一致するものだけセット
  var validMovement = ['Quartz', 'Automatic', 'Manual'];
  if (aiData.movementType && validMovement.indexOf(aiData.movementType) !== -1) {
    set('watch_di_movementType', aiData.movementType);
  }

  // 石数（Jewels）。正の整数(1〜99)のときのみセット。それ以外（null・0・文字列・範囲外）は未セット。
  // 機械式（Automatic/Manual）なのに取得できなかった場合のみ警告対象とする（Quartzは警告なし）。
  var jewelWarning = false;
  var jc = aiData.jewelCount;
  if (typeof jc === 'number' && Number.isInteger(jc) && jc >= 1 && jc <= 99) {
    set('watch_di_jewelCount', jc);
  } else if (aiData.movementType === 'Automatic' || aiData.movementType === 'Manual') {
    jewelWarning = true;
    setWatchAiFieldWarning('watch_di_jewelCount', '⚠ ' + jewelWarningText);
  }

  var validDisplay = ['Analog', 'Digital', 'Analog-Digital'];
  if (aiData.displayType && validDisplay.indexOf(aiData.displayType) !== -1) {
    set('watch_di_displayType', aiData.displayType);
  }
  var validBand = ['Textile', 'Metal', 'Leather', 'No Band'];
  var bandWarning = false;
  if (aiData.bandMaterial && validBand.indexOf(aiData.bandMaterial) !== -1) {
    set('watch_di_bandMaterial', aiData.bandMaterial);
  } else if (aiData.bandMaterial) {
    // "Unknown" または既知4値以外 → 選択肢はセットせず警告のみ表示
    bandWarning = true;
    setWatchAiFieldWarning('watch_di_bandMaterial', '⚠ ' + bandWarningText);
  }
  set('watch_di_bandDetail', aiData.bandDetail || '');

  var validCase = ['NOT Gold/Silver Plated', 'Gold/Silver Plated', 'Metal Clad w/Precious Metal', 'Wholly of Precious Metal', 'Other'];
  if (aiData.caseMaterial && validCase.indexOf(aiData.caseMaterial) !== -1) {
    set('watch_di_caseMaterial', aiData.caseMaterial);
  }
  set('watch_di_caseDetail', aiData.caseDetail || '');

  var validBack = ['Other', 'Wholly of Precious Metal'];
  if (aiData.backplateMaterial && validBack.indexOf(aiData.backplateMaterial) !== -1) {
    set('watch_di_backplateMaterial', aiData.backplateMaterial);
  }
  set('watch_di_backplateDetail', aiData.backplateDetail || '');

  // 製造国（一括セット → changeイベントで各パーツに反映）
  var countryEl = document.getElementById('watch_di_countryMain');
  if (countryEl && aiData.country) {
    var countryOptions = Array.from(countryEl.options).map(function (o) { return o.value; });
    if (countryOptions.indexOf(aiData.country) !== -1) {
      countryEl.value = aiData.country;
    } else {
      countryEl.value = 'Other';
    }
    countryEl.dispatchEvent(new Event('change'));
  }

  // ムーブメント変更の副作用を反映
  document.getElementById('watch_di_movementType').dispatchEvent(new Event('change'));

  // HTSUSコード（数字10桁のままセット。ドット付きへの変換はしない）
  if (aiData.htsus) {
    var digits = String(aiData.htsus).replace(/[^0-9]/g, '');
    if (digits.length === 10) {
      set('watch_di_htsCode', digits);
      validateHtsFormat(digits);
    }
  }

  // HTSUS候補ヒントも更新
  updateHtsHint();

  // AIバッジ表示（上部のサマリ表示。フィールド直下のインライン警告とは別に従来どおり残す）
  var badge = document.getElementById('watch_aiResultBadge');
  if (badge) {
    var reasonText = aiData.reason ? '💡 ' + aiData.reason : '';
    var bandWarningHtml = bandWarning
      ? '<div class="ai-reason" style="color:#b3261e;">⚠ ' + escapeHtml(bandWarningText) + '</div>'
      : '';
    var jewelWarningHtml = jewelWarning
      ? '<div class="ai-reason" style="color:#b3261e;">⚠ ' + escapeHtml(jewelWarningText) + '</div>'
      : '';
    badge.innerHTML = '✨ <strong>AI入力補助</strong> — 内容を確認・修正してください。<strong>価格は必ず手入力してください</strong>（申告価格と出品価格が異なる場合があります）。' +
      (reasonText ? '<div class="ai-reason">' + escapeHtml(reasonText) + '</div>' : '') +
      bandWarningHtml +
      jewelWarningHtml;
    badge.style.display = 'block';
  }

  // AI読み取り完了後は「印刷プレビューへ直接進む」ボタンを表示
  var printDirectBtn = document.getElementById('watch_di_printDirectBtn');
  if (printDirectBtn) printDirectBtn.style.display = 'block';

  // 警告フィールドが画面外の場合もあるため、最初の警告フィールドへスクロールする
  // （フォーム内での上下順は石数欄の方がバンド欄より上のため、石数を優先する）
  var firstWarnFieldId = jewelWarning ? 'watch_di_jewelCount' : (bandWarning ? 'watch_di_bandMaterial' : null);
  if (firstWarnFieldId) {
    var firstWarnField = document.getElementById(firstWarnFieldId);
    if (firstWarnField && firstWarnField.scrollIntoView) {
      firstWarnField.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

// ---------------------------------------------------------
// Watch Worksheet機能: イベント登録
// ---------------------------------------------------------
window.addEventListener('load', function () {
  setupInputSection();
  setupWizardSection();
  setupPrintSection();

  // ホームの緑ボタン「⌚ AIでWatch Worksheetを作成する」
  document.getElementById('watchAiHomeBtn').addEventListener('click', startWatchAiFlowHome);

  // ホームの「⌚ Watch Worksheetを手動で作成」リンク → 入力方式選択（貼り付け/直接入力）へ
  document.getElementById('watchManualLink').addEventListener('click', function () {
    showSection('watch_sectionInput');
  });
});

// =========================================================
// FedEx貨物フォーム入力 機能（v1.6.0で追加）
// =========================================================
//
// FedExが通関時に送ってくるMicrosoft Forms形式「貨物の詳細な説明をご提供ください」への
// 回答案を半自動で作成する機能。商品ページ（eBay/メルカリ等）をAIで読み取って回答一式
// （品目名・用途・材質・製造者・HSコード候補等）を生成し、フォームの質問を読み取って
// 対応表（マッピング）を作り、人が確認したうえで各入力欄へ書き込む。
//
// 【重要】送信の自動化は一切行わない。送信ボタン（submit等）を探す・操作するコードは
// この機能のどこにも書かない（fedexWriteAnswersFuncのコメント参照）。
//
// 既存機能（HSコード分析・TSCA・Watch Worksheet）のコード・関数は一切変更していない。
// showSection()のsections配列への'sectionFedex'追加のみ、Watch Worksheet統合時と同じ
// 「新規定義せず配列に追加する」既存の統合パターンを踏襲している。

state.fedex = {
  awb: '',
  items: [],              // [{name_en, use_en, materials_en, maker_name_en, maker_address_en, hts_candidate, is_textile, notes}]
  editingIndex: null,     // 品目リストの何番目を編集中か（nullなら新規追加モード）
  makerAddressSource: '', // 現在の入力欄の製造者住所の由来: 'dict'(辞書/カスタム保存から自動補完) / 'manual'(人が手入力・確定) / ''(未確定)
                          // 'manual'のときだけ、品目リストへの追加時にカスタムメーカー辞書へ自動保存する
                          // （辞書ヒット済み・AI候補をそのまま確認しただけの場合は重複保存しない）。
  aiAddressCandidate: null, // 「AIに住所候補を聞く」の直近の結果（未検証の候補。確認チェックを入れるまで採用しない）
  lastPageInfo: null,    // 直近にAIで読み取ったページ情報（getPageInfo/getFedexPageInfoFromUrlの結果）。
                          // 「AIにメーカー候補を聞く」で品目名と併せてAIへの入力に使う（v1.7.0で追加）。
  makerAiSeq: 0,          // 「AIにメーカー候補を聞く」の世代トークン。品目の切替・下書きクリア時に
                          // ++することで、遅れて届いた古いAI応答が現在の編集対象に誤反映されるのを防ぐ。
  addressAiSeq: 0,        // 「AIに住所候補を聞く」の世代トークン（用途はmakerAiSeqと同様、別カウンタ）。
  makersData: null,       // data/manufacturers.json の内容（遅延ロード）
  formQuestions: null,    // フォーム読み取り結果 [{title, type, options}]
  mapping: null,          // 対応表 [{title, type, options, fieldKey, value, matched}]
  writeResults: null,     // 書き込み結果 [{title, success, value, reason}]
  completed: false        // フォーム書き込み結果を表示済みフラグ。trueのまま「ホームへ」を押すとフォームを完全クリアする
                          // （TSCA機能のstate.tsca.completedと同じ扱い）。
};

// ---------------------------------------------------------
// 共通ユーティリティ
// ---------------------------------------------------------

/** 全角スペース・連続空白を正規化して除去した文字列を返す。 */
function fedexNormalizeValue(s) {
  return String(s == null ? '' : s).replace(/[　]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 複数品目の値を様式の書式に整形する共通関数。全画面（品目リスト・対応表）から使い回す。
 *  品目が1件ならその値をそのまま、複数なら「1.値;2.値;3.値」形式（番号+ピリオド、
 *  セミコロンの前後にスペースなし）で返す。空の値は除外しない（品目の並び順を保つため）。 */
function fedexFormatMultiValue(values) {
  var cleaned = (values || []).map(fedexNormalizeValue);
  if (cleaned.length === 0) return '';
  if (cleaned.length === 1) return cleaned[0];
  return cleaned.map(function(v, i) { return (i + 1) + '.' + v; }).join(';');
}

function showFedexSub(id) {
  ['fedexSubItems', 'fedexSubMapping', 'fedexSubResult'].forEach(function(sid) {
    var el = document.getElementById(sid);
    if (el) el.style.display = (sid === id) ? '' : 'none';
  });
}

function showFedexAiBadge(show, notes) {
  var el = document.getElementById('fedexAiResultBadge');
  if (!el) return;
  if (show) {
    el.innerHTML = '✨ <strong>AI入力補助</strong> — 内容を確認・修正してから品目リストに追加してください' +
      (notes ? '<div class="ai-reason">💡 ' + escapeHtml(notes) + '</div>' : '');
  }
  el.style.display = show ? '' : 'none';
}

// ---------------------------------------------------------
// OpenAI呼び出し（既存のcallOpenAI/tscaCallAiJsonと同じエンドポイント・モデル・
// 認証・エラーハンドリングを踏襲した汎用JSON応答パーサ版。既存ヘルパーは
// title/description等の固定フィールド専用のため変更せず、同じ呼び出しパターンで
// 汎用JSONを返す版をこの機能用に用意している）
// ---------------------------------------------------------
function fedexOpenAiJsonCall(systemPrompt, userContent, cb) {
  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.openaiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      max_completion_tokens: 500
    })
  })
  .then(function(r) {
    if (!r.ok) {
      return r.json().then(function(errBody) {
        throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status));
      });
    }
    return r.json();
  })
  .then(function(data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    var s = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    var start = s.indexOf('{');
    var end = s.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('AIの応答にJSONが含まれていませんでした');
    var obj;
    try {
      obj = JSON.parse(s.slice(start, end + 1));
    } catch (e) {
      throw new Error('JSONの解析に失敗しました: ' + e.message);
    }
    cb(null, obj);
  })
  .catch(function(e) {
    cb(e, null);
  });
}

/** 開いているページ／URLから取得したpageInfoをAIに渡し、品目データ一式のJSONを生成する。
 *  材質のルールはTSCA機能のtscaAiSystemPrompt()の材質ルールと必ず整合させている:
 *  ページに記載があればその値をそのまま使い、なければ"approx."付きの概算にする。
 *  name_en の状態表記(Used/New)・年齢固定値・Collectible形式・他セラー年齢表記コピー禁止も
 *  TSCA機能のtscaAiSystemPrompt()を共通基準として同様に移植している（2026-08-13対応。
 *  TSCA機能自体は変更していない）。機械ガード（tscaFindInvalidAgeLabels流用）は
 *  fedexFillDraftFromAi（AI応答受領時・警告）とfedexCommitItemDraft（品目追加時・
 *  ブロック）で行う。 */
function fedexCallAiJson(pageInfo, cb) {
  var lines = [
    'Product URL: ' + (pageInfo.url || ''),
    'Product name: ' + (pageInfo.productName || '')
  ];
  if (pageInfo.brand)       lines.push('Brand: ' + pageInfo.brand);
  if (pageInfo.condition)   lines.push('Condition: ' + pageInfo.condition);
  if (pageInfo.category)    lines.push('Category on site: ' + pageInfo.category);
  if (pageInfo.description) lines.push('Description: ' + pageInfo.description);
  var userContent = lines.join('\n');

  var systemPrompt = [
    'You are helping prepare a US customs declaration (FedEx shipment) for a product exported from Japan to the US.',
    'Given the product page information below, return ONLY a JSON object with exactly these fields.',
    'ALL values must use half-width (ASCII) English letters, numbers, and punctuation only. No Japanese characters.',
    '  "name_en": a concise English product name/title following these rules:',
    '    - Start with the condition word "Used" or "New": use "Used" if the source indicates a secondhand',
    '      item (中古, used, pre-owned, 目立った傷や汚れなし, etc.); use "New" ONLY if the source clearly',
    '      states new/unused/unopened (新品, 未使用, 未開封, etc.); if undetermined, use "Used".',
    '    - For toys and collectibles, use this exact format (no quotes around the product name,',
    '      no comma before the age statement):',
    '      <Condition> <Brand> <short product name> <item type> For Ages NN+',
    '      Trading cards and card games always use " For Ages 13+"; ALL other toys and',
    '      collectibles (anime/manga figures, character goods, plush toys, model kits, dolls, and toys',
    '      meant for actual play) always use " For Ages 15+", even if originally marketed',
    '      to young children. IGNORE any age label in the source information (e.g. "4+", "対象年齢6歳以上")',
    '      — never copy it; use ONLY the fixed For Ages 13+ / For Ages 15+ values above.',
    '    - For all other products (not a toy or collectible), use this format with NO age statement:',
    '      <Condition> <Brand> <short product name> <item type>',
    '    - The angle brackets above are placeholder labels only, never print literal brackets. <Brand> is',
    '      optional: when the brand is unknown or the item is unbranded, OMIT that word entirely — never',
    '      write "Unbranded", "No Brand", "Generic", or empty brackets [] in its place.',
    '    - No marketing language. Keep it a few words beyond the condition/format above.',
    '  "use_en": the product\'s intended use in English, e.g. "for retail sale". For collector items/hobby goods use something like "for collection/display" when that fits the context better than "for retail sale".',
    '  "materials_en": material composition in English.',
    '    - If the source information states materials (素材, 材質, "Material", etc.), use them, translated into standard English material names. This takes priority.',
    '    - Otherwise use the industry-standard composition for this type of product (e.g. painted finished figures = PVC approx. 90% / ABS approx. 10%; trading cards = paper and cardboard; plush toys = polyester fabric and stuffing), with each material given an approximate percentage prefixed with "approx.", adding up to roughly 100%.',
    '    - Write a percentage WITHOUT "approx." only when that exact figure is explicitly stated in the source information.',
    '    - List at most 4 materials, comma-separated (e.g. "Cotton 100%" or "PVC approx. 90%, ABS approx. 10%").',
    '  "maker_name_en": the manufacturer/maker company name in English if it can be determined from the source information, otherwise "" (empty string). Do not guess a maker that is not supported by the source information.',
    '  "is_textile": exactly "yes" or "no" — whether the product itself is a textile product (clothing, fabric goods, bags made mainly of fabric, etc.). Figures, toys, electronics, ceramics, etc. are "no" even if they include small fabric parts.',
    '  "hts_candidate": a CANDIDATE destination-country HTS/HS classification code, digits and dots only (e.g. "9503.00.00.90"), or "" if you cannot estimate one. This is only a candidate for the user to verify, never a final answer.',
    '  "notes": one short sentence in Japanese noting any caveat about the classification or missing information, or "" if none.',
    'Return ONLY the JSON object. No markdown, no code fences, no explanation outside the JSON.'
  ].join('\n');

  fedexOpenAiJsonCall(systemPrompt, userContent, cb);
}

// ---------------------------------------------------------
// (a) 開いているページをAIで読み取り — 既存のgetPageInfo()をそのまま使用する
// ---------------------------------------------------------
function fedexRunAiFromActivePage() {
  var btn = document.getElementById('fedexAddFromPageBtn');
  var msgEl = document.getElementById('fedexAiMsg');
  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }
  btn.disabled = true;
  showMessage(msgEl, 'info', '分析中…');

  getPageInfo(function(pageInfo, errReason) {
    if (!pageInfo) {
      btn.disabled = false;
      showMessage(msgEl, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品ページを開いてから試してください。手入力で品目を追加することもできます。');
      return;
    }
    state.fedex.lastPageInfo = pageInfo;
    fedexCallAiJson(pageInfo, function(err, aiData) {
      btn.disabled = false;
      if (err || !aiData) {
        showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー') + '。手入力で品目を追加してください。');
        return;
      }
      msgEl.style.display = 'none';
      fedexFillDraftFromAi(aiData);
    });
  });
}

// ---------------------------------------------------------
// (b) URLから読み取り（メルカリ等） — 裏タブを開いて取得する
// ---------------------------------------------------------

/** getPageInfo()の内側の抽出関数と全く同じ内容の独立関数。
 *  (b)は対象タブがアクティブタブではない（裏タブ）ため、getPageInfo()自体は使えない。
 *  chrome.scripting.executeScriptのfuncはクロージャを持ち越せない（実行先で完全に
 *  独立した関数として評価される）ため、getPageInfo()を変更せずに済むよう、
 *  同じ抽出ロジックをこの独立関数として複製している。
 *  【保守メモ】getPageInfo()内の抽出ロジックを変更した場合はこちらも合わせて更新すること。
 *  なお、eBayは呼び出し元（getFedexPageInfoFromUrl）のホスト名チェックで事前に拒否される
 *  （アカウント保護のため自動アクセス禁止）ので、ここにeBay用の分岐は不要。 */
function fedexPageExtractFunc() {
  var url = location.href;
  var host = location.hostname;

  function getText(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (el && el.textContent.trim()) return el.textContent.trim().substring(0, 400);
    }
    return '';
  }
  function getMeta(names) {
    for (var i = 0; i < names.length; i++) {
      var el = document.querySelector('meta[property="' + names[i] + '"],meta[name="' + names[i] + '"]');
      if (el && el.getAttribute('content')) return el.getAttribute('content');
    }
    return '';
  }

  var jsonldProduct = null;
  var scripts = document.querySelectorAll('script[type="application/ld+json"]');
  for (var si = 0; si < scripts.length; si++) {
    try {
      var d = JSON.parse(scripts[si].textContent);
      var items = d['@graph'] ? d['@graph'] : (Array.isArray(d) ? d : [d]);
      for (var ii = 0; ii < items.length; ii++) {
        if (items[ii]['@type'] === 'Product') { jsonldProduct = items[ii]; break; }
      }
      if (jsonldProduct) break;
    } catch (e) {}
  }

  var productName = '';
  var brand = '';
  var condition = '';
  var description = '';
  var category = '';

  if (host.includes('mercari.com')) {
    productName = getText(['h1[class*="name"]', 'h1[data-testid="name"]', 'h1', 'p[data-testid="product-name"]']);
    description = getText(['[data-testid="description"]', 'p[class*="description"]', '[class*="ItemDescription"]']).substring(0, 300);
    condition   = getText(['[data-testid="condition"]', '[class*="condition"]', 'span[class*="status"]']);
    category    = getText(['[data-testid="breadcrumb"]', 'nav[aria-label="breadcrumb"]', '.breadcrumb']).substring(0, 100);
    brand       = getText(['[data-testid="brand"]', '[class*="brand"]']);
  }
  else if (host.includes('auctions.yahoo.co.jp') || host.includes('buyee.jp')) {
    productName = getText(['h1[class*="Product__title"]', '.Product__title', 'h1']);
    description = getText(['.ProductExplanation__itemDescription', '.ProductDetail__description', '[class*="description"]']).substring(0, 300);
    condition   = getText(['.ProductDetail__condition', '[class*="condition"]']);
  }
  else if (host.includes('hardoff.co.jp') || host.includes('bookoff.co.jp')) {
    productName = getText(['h1', '.item-name', '.product-name']);
    description = getText(['.item-detail', '.product-detail', '.description']).substring(0, 300);
  }

  if (jsonldProduct) {
    if (!productName) productName = jsonldProduct.name || '';
    if (!brand && jsonldProduct.brand) brand = typeof jsonldProduct.brand === 'string' ? jsonldProduct.brand : (jsonldProduct.brand.name || '');
    if (!description && jsonldProduct.description) description = String(jsonldProduct.description).substring(0, 300);
    if (!condition && jsonldProduct.itemCondition) condition = String(jsonldProduct.itemCondition).replace(/https?:\/\/schema\.org\//, '').replace('Condition', '');
  }

  if (!productName) productName = getText(['h1']) || getMeta(['og:title']) || document.title;
  if (!description) description = getMeta(['og:description', 'description']).substring(0, 300);

  return {
    url: url,
    host: host,
    productName: productName,
    brand: brand,
    condition: condition,
    description: description,
    category: category
  };
}

/** URLを裏タブ（非アクティブ）で開き、読み込み完了 + 1.5秒待機してから
 *  fedexPageExtractFuncを実行して商品情報を取得し、タブを閉じる。
 *  eBayの商品ページ（hostnameに"ebay."を含む）は自動アクセス禁止のため拒否する
 *  （アカウント保護のための絶対要件。ここは緩めない）。 */
function getFedexPageInfoFromUrl(url, cb) {
  var hostname;
  try {
    hostname = new URL(url).hostname;
  } catch (e) {
    cb(null, 'URLの形式が正しくありません');
    return;
  }
  if (hostname.indexOf('ebay.') !== -1) {
    cb(null, 'eBayの商品ページはタブで開いて「開いているページをAIで読み取り」をご利用ください');
    return;
  }

  chrome.tabs.create({ active: false, url: url }, function(tab) {
    if (chrome.runtime.lastError || !tab) {
      cb(null, (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'タブを開けませんでした');
      return;
    }
    var tabId = tab.id;
    var done = false;

    function finish(result, err) {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timeoutId);
      chrome.tabs.remove(tabId, function() { /* 閉じられなくても致命的ではないため無視 */ });
      cb(result, err);
    }

    var timeoutId = setTimeout(function() {
      finish(null, 'ページの読み込みがタイムアウトしました');
    }, 20000);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
      // 読み込み完了後、さらに1.5秒待機してから抽出する（JS描画待ち）
      setTimeout(function() {
        chrome.tabs.get(tabId, function(currentTab) {
          if (chrome.runtime.lastError || !currentTab) { finish(null, (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'タブの情報を取得できませんでした'); return; }
          var currentHostname;
          try { currentHostname = new URL(currentTab.url).hostname; } catch (e) { currentHostname = ''; }
          if (currentHostname.indexOf('ebay.') !== -1) {
            finish(null, 'リダイレクト先がeBayのため読み取りを中止しました。eBayの商品ページはタブで開いて「開いているページをAIで読み取り」をご利用ください');
            return;
          }
          chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: fedexPageExtractFunc
          }, function(results) {
            if (chrome.runtime.lastError) { finish(null, chrome.runtime.lastError.message); return; }
            if (results && results[0] && results[0].result) {
              finish(results[0].result, null);
            } else {
              finish(null, 'ページ情報を取得できませんでした');
            }
          });
        });
      }, 1500);
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function fedexRunAiFromUrl() {
  var btn = document.getElementById('fedexAddFromUrlBtn');
  var urlEl = document.getElementById('fedexUrlInput');
  var msgEl = document.getElementById('fedexAiMsg');
  var url = fedexNormalizeValue(urlEl.value);

  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }
  if (!url) {
    showMessage(msgEl, 'error', 'URLを入力してください。');
    return;
  }

  btn.disabled = true;
  showMessage(msgEl, 'info', 'ページを読み込み中…');

  getFedexPageInfoFromUrl(url, function(pageInfo, errReason) {
    if (!pageInfo) {
      btn.disabled = false;
      showMessage(msgEl, 'error', errReason || 'ページ情報を取得できませんでした');
      return;
    }
    state.fedex.lastPageInfo = pageInfo;
    showMessage(msgEl, 'info', '分析中…');
    fedexCallAiJson(pageInfo, function(err, aiData) {
      btn.disabled = false;
      if (err || !aiData) {
        showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー') + '。手入力で品目を追加してください。');
        return;
      }
      msgEl.style.display = 'none';
      fedexFillDraftFromAi(aiData);
    });
  });
}

/** AI応答を品目編集欄（下書き）に流し込む。まだ品目リストへは追加しない
 *  （TSCA機能と同様、必ず人が確認・修正してから「＋ 品目リストに追加」で確定する）。
 *  2026-08-13対応: name_enの年齢表記を機械ガード（tscaFindInvalidAgeLabels流用、
 *  TSCA共通基準）で検査し、不正な表記があれば警告を表示する（ここではまだブロックしない。
 *  実際の追加ブロックはfedexCommitItemDraft側で行う。この画面はAI応答受領直後で、
 *  人が確認・修正する前提のため）。 */
function fedexFillDraftFromAi(aiData) {
  state.fedex.makerAiSeq++;
  state.fedex.addressAiSeq++;
  // ブランド不明時のプレースホルダー語・空角括弧を機械的に除去（2026-08-14対応）
  var nameEn = sanitizeBrandPlaceholder(aiData.name_en || '');
  document.getElementById('fedexItemName').value = nameEn;
  document.getElementById('fedexItemUse').value = aiData.use_en || '';
  document.getElementById('fedexItemMaterials').value = aiData.materials_en || '';
  document.getElementById('fedexItemMakerName').value = aiData.maker_name_en || '';
  document.getElementById('fedexItemMakerAddress').value = '';
  document.getElementById('fedexItemHts').value = aiData.hts_candidate || '';
  document.getElementById('fedexItemTextile').value = (aiData.is_textile === 'yes') ? 'yes' : 'no';
  state.fedex.makerAddressSource = '';
  document.getElementById('fedexMakerSourceNote').style.display = 'none';
  document.getElementById('fedexAiAddressCandidate').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
  showFedexAiBadge(true, aiData.notes);

  var badAge = tscaFindInvalidAgeLabels(nameEn);
  if (badAge.length) {
    var msgEl = document.getElementById('fedexAiMsg');
    if (msgEl) {
      showMessage(msgEl, 'error', TSCA_AGE_LABEL_ERROR + '（検出: ' + badAge.join(', ') + '）品目名（英語）を修正してから追加してください。');
    }
  }

  if (aiData.maker_name_en) {
    fedexLookupMaker(aiData.maker_name_en, function(found) { fedexApplyMakerLookupResult(found); });
  } else {
    document.getElementById('fedexMakerLookupMsg').style.display = 'none';
  }
}

// ---------------------------------------------------------
// メーカー住所の自動補完（辞書 data/manufacturers.json + カスタム保存）
// ---------------------------------------------------------
function fedexEnsureMakersData(cb) {
  if (state.fedex.makersData) { cb(); return; }
  fetch(chrome.runtime.getURL('data/manufacturers.json'))
    .then(function(r) { return r.json(); })
    .then(function(d) { state.fedex.makersData = d; cb(); })
    .catch(function(e) {
      console.error('manufacturers.json load error', e);
      state.fedex.makersData = { makers: [] };
      cb();
    });
}

/** メーカー名文字列を、data/manufacturers.json と chrome.storage.local保存のカスタム
 *  メーカー一覧の両方に対して、namesリストとの部分一致（どちらかがどちらかを含む）で照合する。
 *  見つかった場合は該当エントリを、見つからない場合は null を cb に渡す。 */
function fedexLookupMaker(nameStr, cb) {
  var q = fedexNormalizeValue(nameStr).toLowerCase();
  if (!q || q.length < 2) { cb(null); return; }
  fedexEnsureMakersData(function() {
    chrome.storage.local.get(['_hsFedexCustomMakers'], function(stored) {
      var custom = [];
      try { custom = JSON.parse(stored._hsFedexCustomMakers || '[]'); } catch (e) { custom = []; }
      var all = (state.fedex.makersData.makers || []).concat(custom);
      var found = null;
      for (var i = 0; i < all.length && !found; i++) {
        var names = all[i].names || [];
        for (var j = 0; j < names.length; j++) {
          var n = fedexNormalizeValue(names[j]).toLowerCase();
          if (!n) continue;
          // 5文字以下の短い名称（GSC/TPC/TOMY/Alter/TAITO等）は部分一致だと
          // 無関係な社名の一部に誤爆しやすいため完全一致のみでヒットとする。
          // 6文字以上は従来どおり双方向の部分一致。
          if (n.length <= 5) {
            if (q === n) { found = all[i]; break; }
          } else if (q.indexOf(n) !== -1 || n.indexOf(q) !== -1) { found = all[i]; break; }
        }
      }
      cb(found);
    });
  });
}

function fedexApplyMakerLookupResult(found) {
  var msgEl = document.getElementById('fedexMakerLookupMsg');
  var noteEl = document.getElementById('fedexMakerSourceNote');
  if (found) {
    document.getElementById('fedexItemMakerAddress').value = found.address_en || '';
    state.fedex.makerAddressSource = 'dict';
    msgEl.style.display = 'none';
    var noteParts = [];
    if (found.note) noteParts.push(found.note);
    if (found.source) noteParts.push('出典: ' + found.source);
    if (noteParts.length) {
      noteEl.textContent = noteParts.join(' / ');
      noteEl.style.display = '';
    } else {
      noteEl.style.display = 'none';
    }
  } else {
    state.fedex.makerAddressSource = '';
    noteEl.style.display = 'none';
    showMessage(msgEl, 'warn', '辞書に一致するメーカーが見つかりません。住所を入力するか「AIに住所候補を聞く」を押してください。');
  }
}

/** 辞書にないメーカーの住所を人が手入力で確定させた場合、次回から同様に部分一致で
 *  補完できるよう chrome.storage.local にカスタムメーカーとして自動保存する。
 *  同名（namesとの一致）の既存カスタムエントリがあれば上書き更新する。 */
function fedexSaveCustomMaker(nameEn, addressEn) {
  chrome.storage.local.get(['_hsFedexCustomMakers'], function(stored) {
    var custom = [];
    try { custom = JSON.parse(stored._hsFedexCustomMakers || '[]'); } catch (e) { custom = []; }
    var normName = fedexNormalizeValue(nameEn);
    var normNameLower = normName.toLowerCase();
    var idx = -1;
    for (var i = 0; i < custom.length; i++) {
      var names = custom[i].names || [];
      for (var j = 0; j < names.length; j++) {
        if (fedexNormalizeValue(names[j]).toLowerCase() === normNameLower) { idx = i; break; }
      }
      if (idx !== -1) break;
    }
    var entry = {
      id: (idx !== -1 && custom[idx].id) ? custom[idx].id : ('custom_' + Date.now() + '_' + Math.floor(Math.random() * 1000)),
      names: [normName],
      name_en: normName,
      address_en: fedexNormalizeValue(addressEn),
      source: '',
      verified: '',
      note: 'ユーザー入力'
    };
    if (idx !== -1) custom[idx] = entry; else custom.push(entry);
    chrome.storage.local.set({ _hsFedexCustomMakers: JSON.stringify(custom) });
  });
}

/** 「AIに住所候補を聞く」。結果は必ず「未検証の候補」ラベル付きで表示し、
 *  確認チェックボックス（fedexAiAddressConfirm）にチェックを入れるまで
 *  品目データ（住所欄）へは反映しない。 */
function fedexAskAiForAddress() {
  var btn = document.getElementById('fedexAskAiAddressBtn');
  var msgEl = document.getElementById('fedexMakerLookupMsg');
  var makerName = fedexNormalizeValue(document.getElementById('fedexItemMakerName').value);

  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }
  if (!makerName) {
    showMessage(msgEl, 'error', '先に製造者の会社名（英語）を入力してください。');
    return;
  }

  btn.disabled = true;
  showMessage(msgEl, 'info', 'AIに住所候補を問い合わせ中…');

  state.fedex.addressAiSeq++;
  var mySeq = state.fedex.addressAiSeq;

  var systemPrompt = [
    'You are helping find the likely business address of a Japanese (or other) manufacturer for a US customs declaration.',
    'Given a manufacturer/company name, return ONLY a JSON object with exactly these fields:',
    '  "address_en": your best-guess candidate address in English, half-width characters, in the format appropriate for a customs form (street, city/ward, prefecture/state, postal code, country). If you cannot determine a plausible address, return "".',
    '  "note": one short sentence in Japanese noting your confidence level or any caveat, or "" if none.',
    'This is only a CANDIDATE for a human to verify against the official company website before use — do not present it as confirmed fact.',
    'Return ONLY the JSON object, no markdown, no explanation.'
  ].join('\n');
  var userContent = 'Manufacturer name: ' + makerName;

  fedexOpenAiJsonCall(systemPrompt, userContent, function(err, obj) {
    btn.disabled = false;
    if (mySeq !== state.fedex.addressAiSeq) return; // 別品目への切替等で無効化された古い応答は破棄
    if (err || !obj || !fedexNormalizeValue(obj.address_en)) {
      showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '住所候補を取得できませんでした') + '。手入力してください。');
      return;
    }
    msgEl.style.display = 'none';
    state.fedex.aiAddressCandidate = fedexNormalizeValue(obj.address_en);
    document.getElementById('fedexAiAddressCandidateText').textContent =
      state.fedex.aiAddressCandidate + (obj.note ? '（' + obj.note + '）' : '');
    document.getElementById('fedexAiAddressConfirm').checked = false;
    document.getElementById('fedexAiAddressCandidate').style.display = '';
  });
}

// ---------------------------------------------------------
// メーカー名の候補提示（v1.7.0で追加）— 「AIにメーカー候補を聞く」「一覧から選ぶ」
// 「不明のまま進む」の3導線。いずれもメーカー名欄の直下に配置。
// ---------------------------------------------------------

/** 品目名＋直近のAI読み取り済みページ情報（あれば）をAIに渡し、正式な会社名の候補を
 *  最大3件JSONで取得する。ブランド名ではなく法人名（Co., Ltd.等）を返させる。 */
function fedexCallAiMakerCandidates(itemName, pageInfo, cb) {
  var lines = ['Item name (English, as currently entered for this shipment): ' + itemName];
  if (pageInfo) {
    if (pageInfo.productName) lines.push('Product page title: ' + pageInfo.productName);
    if (pageInfo.brand)       lines.push('Brand shown on page: ' + pageInfo.brand);
    if (pageInfo.category)    lines.push('Category on site: ' + pageInfo.category);
    if (pageInfo.description) lines.push('Description: ' + pageInfo.description);
    if (pageInfo.url)         lines.push('Product URL: ' + pageInfo.url);
  }
  var userContent = lines.join('\n');

  var systemPrompt = [
    'You are helping identify the manufacturer for a US customs declaration (FedEx shipment) of a Japanese product (any genre, e.g. toys, figures, trading cards, apparel, electronics, watches, housewares, etc.).',
    'Return the official English LEGAL COMPANY NAME (juridical person) of the manufacturer most likely responsible for this product — a legal entity name such as "BANDAI SPIRITS Co., Ltd.", NOT a brand name, product line name, or IP/franchise name.',
    'If you cannot determine a single manufacturer with confidence, return up to 3 plausible candidates, most likely first.',
    'Return ONLY a JSON object with exactly this field:',
    '  "candidates": an array of up to 3 objects, each with:',
    '    "name_en": the official English company name (half-width characters, include the legal suffix such as "Co., Ltd." when known)',
    '    "name_ja": the Japanese company name if known, otherwise ""',
    '    "reason": one short sentence in Japanese explaining why this candidate is plausible',
    'If you cannot determine any plausible candidate at all, return {"candidates": []}.',
    'Return ONLY the JSON object. No markdown, no code fences, no explanation outside the JSON.'
  ].join('\n');

  fedexOpenAiJsonCall(systemPrompt, userContent, cb);
}

function fedexAskAiForMaker() {
  var btn = document.getElementById('fedexAskAiMakerBtn');
  var msgEl = document.getElementById('fedexMakerBtnMsg');
  var itemName = fedexNormalizeValue(document.getElementById('fedexItemName').value);

  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';

  if (!itemName) {
    showMessage(msgEl, 'error', '先に品目名を入力してください。');
    return;
  }
  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }

  btn.disabled = true;
  showMessage(msgEl, 'info', 'AIにメーカー候補を問い合わせ中…');

  state.fedex.makerAiSeq++;
  var mySeq = state.fedex.makerAiSeq;

  fedexCallAiMakerCandidates(itemName, state.fedex.lastPageInfo, function(err, obj) {
    btn.disabled = false;
    if (mySeq !== state.fedex.makerAiSeq) return; // 別品目への切替等で無効化された古い応答は破棄
    if (err || !obj || !obj.candidates || !obj.candidates.length) {
      showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '候補を取得できませんでした') + '。「一覧から選ぶ」を試すか、手入力してください。');
      return;
    }
    msgEl.style.display = 'none';
    fedexRenderMakerAiCandidates(obj.candidates);
  });
}

/** AIのメーカー候補（最大3件）を選択式のボタン列として表示する。選ぶと
 *  fedexSelectMakerCandidateへ渡し、名前を反映のうえ既存の辞書照合をそのまま実行する。 */
function fedexRenderMakerAiCandidates(candidates) {
  var wrap = document.getElementById('fedexAiMakerCandidates');
  var listEl = document.getElementById('fedexAiMakerCandidatesList');
  listEl.innerHTML = '';

  candidates.slice(0, 3).forEach(function(c) {
    var nameEn = fedexNormalizeValue(c && c.name_en);
    if (!nameEn) return;
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'fedex-maker-candidate-btn';

    var nameEl = document.createElement('div');
    nameEl.className = 'fedex-maker-candidate-name';
    var nameJa = fedexNormalizeValue(c.name_ja);
    nameEl.textContent = nameEn + (nameJa ? '（' + nameJa + '）' : '');
    row.appendChild(nameEl);

    var reason = fedexNormalizeValue(c.reason);
    if (reason) {
      var reasonEl = document.createElement('div');
      reasonEl.className = 'fedex-maker-candidate-reason';
      reasonEl.textContent = reason;
      row.appendChild(reasonEl);
    }

    row.addEventListener('click', function() { fedexSelectMakerCandidate(nameEn); });
    listEl.appendChild(row);
  });

  if (!listEl.children.length) {
    wrap.style.display = 'none';
    var msgEl = document.getElementById('fedexMakerBtnMsg');
    showMessage(msgEl, 'warn', 'AIから有効な候補を得られませんでした。「一覧から選ぶ」を試すか、手入力してください。');
    return;
  }
  wrap.style.display = '';
}

/** AI候補または一覧のいずれかから会社名が選ばれたときの共通処理。
 *  メーカー名欄に反映し、既存の辞書照合（fedexLookupMaker→fedexApplyMakerLookupResult）を
 *  即実行する。辞書ヒットなら住所・出典が自動で入り、ヒットしなければ
 *  fedexApplyMakerLookupResultが既存の「AIに住所候補を聞く」への誘導文を表示する。 */
function fedexSelectMakerCandidate(nameEn) {
  document.getElementById('fedexItemMakerName').value = nameEn;
  document.getElementById('fedexItemMakerAddress').value = '';
  document.getElementById('fedexMakerSourceNote').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
  state.fedex.makerAddressSource = '';
  fedexLookupMaker(nameEn, function(found) { fedexApplyMakerLookupResult(found); });
}

/** 「一覧から選ぶ」。内蔵辞書（data/manufacturers.json）＋chrome.storage.localの
 *  保存済みカスタムメーカーを一覧表示する。 */
function fedexShowMakerList() {
  var msgEl = document.getElementById('fedexMakerBtnMsg');
  msgEl.style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';

  fedexEnsureMakersData(function() {
    chrome.storage.local.get(['_hsFedexCustomMakers'], function(stored) {
      var custom = [];
      try { custom = JSON.parse(stored._hsFedexCustomMakers || '[]'); } catch (e) { custom = []; }
      var all = (state.fedex.makersData.makers || []).concat(custom);
      fedexRenderMakerListPanel(all);
    });
  });
}

function fedexRenderMakerListPanel(all) {
  var panel = document.getElementById('fedexMakerListPanel');
  var listEl = document.getElementById('fedexMakerListItems');
  listEl.innerHTML = '';

  if (!all.length) {
    var empty = document.createElement('div');
    empty.className = 'fedex-maker-list-empty';
    empty.textContent = '登録されているメーカーがありません。';
    listEl.appendChild(empty);
  } else {
    all.forEach(function(m) {
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'fedex-maker-list-row';
      row.textContent = m.name_en || (m.names && m.names[0]) || '(名称未設定)';
      row.addEventListener('click', function() { fedexSelectMakerFromList(m); });
      listEl.appendChild(row);
    });
  }
  panel.style.display = '';
}

/** 一覧から選んだ場合は、辞書エントリと同じ形（name_en/address_en/source/note）を
 *  そのままfedexApplyMakerLookupResultへ渡し、住所・出典欄への反映処理を一本化する。 */
function fedexSelectMakerFromList(m) {
  document.getElementById('fedexItemMakerName').value = m.name_en || '';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
  fedexApplyMakerLookupResult(m);
}

/** 「不明のまま進む」。メーカー名欄に固定文言を入れ、住所欄は空のまま
 *  手入力を促すヒントを表示する。住所を空にするため辞書への自動保存対象にはならない。 */
function fedexSetMakerUnknown() {
  document.getElementById('fedexItemMakerName').value = 'Unknown (secondhand goods)';
  document.getElementById('fedexItemMakerAddress').value = '';
  state.fedex.makerAddressSource = '';
  document.getElementById('fedexMakerSourceNote').style.display = 'none';
  document.getElementById('fedexMakerLookupMsg').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = '';
}

// ---------------------------------------------------------
// 品目リスト（追加・編集・削除） — TSCA機能の商品リストUIパターン（tscaCommitDraft等）を踏襲
// ---------------------------------------------------------
function fedexEffectiveItem(raw) {
  return {
    name_en:          fedexNormalizeValue(raw && raw.name_en),
    use_en:           fedexNormalizeValue(raw && raw.use_en),
    materials_en:     fedexNormalizeValue(raw && raw.materials_en),
    maker_name_en:    fedexNormalizeValue(raw && raw.maker_name_en),
    maker_address_en: fedexNormalizeValue(raw && raw.maker_address_en),
    hts_candidate:    fedexNormalizeValue(raw && raw.hts_candidate),
    is_textile:       (raw && raw.is_textile === 'yes') ? 'yes' : 'no',
    notes:            fedexNormalizeValue(raw && raw.notes)
  };
}

function fedexReadDraftItem() {
  return {
    name_en: document.getElementById('fedexItemName').value,
    use_en: document.getElementById('fedexItemUse').value,
    materials_en: document.getElementById('fedexItemMaterials').value,
    maker_name_en: document.getElementById('fedexItemMakerName').value,
    maker_address_en: document.getElementById('fedexItemMakerAddress').value,
    hts_candidate: document.getElementById('fedexItemHts').value,
    is_textile: document.getElementById('fedexItemTextile').value
  };
}

/** メーカー関連パネル（AI候補・住所候補・一覧・不明ヒント・メッセージ）をすべて非表示にする。
 *  fedexClearDraftItemFieldsの非表示処理を切り出したもの（fedexGoToMappingの画面遷移時にも使う）。 */
function fedexHideMakerPanels() {
  // パネルを閉じる際は進行中のAI応答も世代トークンで無効化する
  // （閉じた後に遅延応答がパネルを再表示・誤反映するのを防ぐ）
  state.fedex.makerAiSeq++;
  state.fedex.addressAiSeq++;
  document.getElementById('fedexMakerSourceNote').style.display = 'none';
  document.getElementById('fedexMakerLookupMsg').style.display = 'none';
  document.getElementById('fedexAiAddressCandidate').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
}

function fedexClearDraftItemFields() {
  state.fedex.makerAiSeq++;
  state.fedex.addressAiSeq++;
  ['fedexItemName', 'fedexItemUse', 'fedexItemMaterials', 'fedexItemMakerName', 'fedexItemMakerAddress', 'fedexItemHts'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.value = '';
  });
  var textileEl = document.getElementById('fedexItemTextile');
  if (textileEl) textileEl.value = 'no';
  fedexHideMakerPanels();
  state.fedex.makerAddressSource = '';
  state.fedex.aiAddressCandidate = null;
  showFedexAiBadge(false);
}

function fedexUpdateAddItemBtnLabel() {
  var btn = document.getElementById('fedexAddItemBtn');
  var cancelBtn = document.getElementById('fedexCancelEditItemBtn');
  var editing = (state.fedex.editingIndex != null);
  if (btn) btn.textContent = editing ? '更新してリストへ反映' : '＋ 品目リストに追加';
  if (cancelBtn) cancelBtn.style.display = editing ? '' : 'none';
}

function fedexRenderItemList() {
  var listEl = document.getElementById('fedexItemList');
  if (!listEl) return;
  var items = state.fedex.items;
  listEl.innerHTML = '';
  if (items.length === 0) { listEl.style.display = 'none'; return; }
  listEl.style.display = '';

  items.forEach(function(it, i) {
    // 2026-08-13 実機テスト指摘対応: 品目1件ぶんを「行（既存の.tsca-product-row）」＋
    // 「任意の住所2行目（.fedex-item-address）」でまとめる .fedex-item-block でラップする。
    // TSCA機能の商品リスト（tscaRenderProductList）はこのラップを使わず、これまでどおり
    // .tsca-product-row を.tsca-product-listの直接の子として並べているため、
    // 「.tsca-product-row + .tsca-product-row」の区切り線CSSはTSCA側では従来どおり効く。
    // FedEx側は新設の「.fedex-item-block + .fedex-item-block」で区切り線を付け直しており、
    // 既存のCSS・TSCA機能のレンダリングには一切手を入れていない。
    var block = document.createElement('div');
    block.className = 'fedex-item-block';

    var row = document.createElement('div');
    row.className = 'tsca-product-row';
    if (state.fedex.editingIndex === i) row.className += ' tsca-product-row-editing';

    var num = document.createElement('span');
    num.className = 'tsca-product-num';
    num.textContent = (i + 1) + '.';

    var text = document.createElement('span');
    text.className = 'tsca-product-text';
    var preview = it.name_en + (it.maker_name_en ? ' — ' + it.maker_name_en : '');
    if (preview.length > 70) preview = preview.substring(0, 70) + '…';
    text.textContent = preview;

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-xs';
    editBtn.textContent = '編集';
    editBtn.addEventListener('click', function() { fedexEditItem(i); });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-ghost btn-xs tsca-product-del';
    delBtn.textContent = '削除';
    delBtn.addEventListener('click', function() { fedexDeleteItem(i); });

    row.appendChild(num);
    row.appendChild(text);
    row.appendChild(editBtn);
    row.appendChild(delBtn);
    block.appendChild(row);

    // メーカー住所があれば2行目として表示する（テキスト選択・コピー可能、長文は折り返し）。
    // 住所が空（未入力・辞書未ヒットで確定していない等）の場合は行を出さない。
    if (it.maker_address_en) {
      var addr = document.createElement('div');
      addr.className = 'fedex-item-address';
      addr.textContent = it.maker_address_en;
      block.appendChild(addr);
    }

    listEl.appendChild(block);
  });
}

/** 入力欄の内容を品目リストへ確定する。品目名が空の場合は何もせず false を返す。
 *  辞書に一致しなかったメーカー住所を人が手入力で確定させた場合（makerAddressSource==='manual'）
 *  はカスタムメーカー辞書へ自動保存する。
 *  2026-08-13対応: name_enの年齢表記を機械ガード（tscaFindInvalidAgeLabels流用、TSCA共通基準）
 *  で検査し、不正な表記（13/15以外の年齢表記）があれば追加をブロックする。黙って書き換え・
 *  削除はしない（TSCA機能と同じ方針）。この場合、戻り値は真偽値ではなく具体的なエラー
 *  メッセージの文字列を返す（呼び出し側は `committed !== true` で失敗を判定し、
 *  文字列ならそのままエラー表示に使う）。 */
function fedexCommitItemDraft() {
  var raw = fedexReadDraftItem();
  var item = fedexEffectiveItem(raw);
  if (!item.name_en) return false;

  var badAge = tscaFindInvalidAgeLabels(item.name_en);
  if (badAge.length) {
    return TSCA_AGE_LABEL_ERROR + '（検出: ' + badAge.join(', ') + '）';
  }

  if (state.fedex.makerAddressSource === 'manual' && item.maker_name_en && item.maker_address_en) {
    fedexSaveCustomMaker(item.maker_name_en, item.maker_address_en);
  }

  var idx = state.fedex.editingIndex;
  if (idx != null && idx >= 0 && idx < state.fedex.items.length) {
    state.fedex.items[idx] = item;
  } else {
    state.fedex.items.push(item);
  }
  state.fedex.editingIndex = null;
  fedexClearDraftItemFields();
  fedexRenderItemList();
  fedexUpdateAddItemBtnLabel();
  return true;
}

function fedexEditItem(index) {
  var it = state.fedex.items[index];
  if (!it) return;
  state.fedex.makerAiSeq++;
  state.fedex.addressAiSeq++;
  state.fedex.editingIndex = index;
  document.getElementById('fedexItemName').value = it.name_en;
  document.getElementById('fedexItemUse').value = it.use_en;
  document.getElementById('fedexItemMaterials').value = it.materials_en;
  document.getElementById('fedexItemMakerName').value = it.maker_name_en;
  document.getElementById('fedexItemMakerAddress').value = it.maker_address_en;
  document.getElementById('fedexItemHts').value = it.hts_candidate;
  document.getElementById('fedexItemTextile').value = (it.is_textile === 'yes') ? 'yes' : 'no';
  // 既にリストにある値をそのまま編集する扱いにし、無変更のまま更新した場合に
  // カスタムメーカー辞書への重複保存が起きないようにする。
  state.fedex.makerAddressSource = it.maker_address_en ? 'dict' : '';
  document.getElementById('fedexMakerSourceNote').style.display = 'none';
  document.getElementById('fedexMakerLookupMsg').style.display = 'none';
  document.getElementById('fedexAiAddressCandidate').style.display = 'none';
  document.getElementById('fedexAiMakerCandidates').style.display = 'none';
  document.getElementById('fedexMakerListPanel').style.display = 'none';
  document.getElementById('fedexMakerUnknownHint').style.display = 'none';
  document.getElementById('fedexMakerBtnMsg').style.display = 'none';
  showFedexAiBadge(false);
  fedexRenderItemList();
  fedexUpdateAddItemBtnLabel();
}

function fedexCancelEditItem() {
  state.fedex.makerAiSeq++;
  state.fedex.addressAiSeq++;
  state.fedex.editingIndex = null;
  fedexClearDraftItemFields();
  fedexRenderItemList();
  fedexUpdateAddItemBtnLabel();
}

function fedexDeleteItem(index) {
  state.fedex.items.splice(index, 1);
  if (state.fedex.editingIndex === index) {
    state.fedex.editingIndex = null;
    fedexClearDraftItemFields();
  } else if (state.fedex.editingIndex != null && state.fedex.editingIndex > index) {
    state.fedex.editingIndex--;
  }
  fedexRenderItemList();
  fedexUpdateAddItemBtnLabel();
}

// ---------------------------------------------------------
// フォームの質問を読み取る
// ---------------------------------------------------------

/** FedExフォーム（Microsoft Forms）のページから質問一覧を抽出する。chrome.scripting.executeScript
 *  で対象タブに対して実行するため、クロージャを持たない独立関数として定義している。
 *  まず[data-automation-id="questionItem"]を試し、0件ならフォールバックとして
 *  見出し要素(h2/h3/[role="heading"])+aria属性ベースの探索を行う。
 *  各質問について {index, title, type, options} を返す。
 *  type判定: input[type=text]またはtextareaが存在すれば"text"、
 *  role="radiogroup"またはinput[type=radio]が存在すれば"radio"（optionsにラベル文字列配列）。 */
function fedexReadQuestionsFunc() {
  function textOf(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }

  function detectTypeAndOptions(container) {
    var type = null;
    var options = [];
    var radioEls = container.querySelectorAll('[role="radio"], input[type="radio"]');
    if (radioEls.length) {
      type = 'radio';
      radioEls.forEach(function(r) {
        var lbl = r.getAttribute('aria-label');
        if (!lbl) lbl = r.getAttribute('value') || r.getAttribute('data-automation-value');
        if (!lbl) {
          var labelEl = r.closest('label');
          if (labelEl) lbl = textOf(labelEl);
        }
        if (!lbl && r.parentElement) lbl = textOf(r.parentElement);
        lbl = (lbl || '').trim();
        if (lbl && options.indexOf(lbl) === -1) options.push(lbl);
      });
    } else {
      var textInput = container.querySelector('[data-automation-id="textInput"], textarea, input[type="text"], input[type="email"], input[type="number"], input[type="tel"], input:not([type])');
      if (textInput) type = 'text';
    }
    return { type: type, options: options };
  }

  var out = [];
  var items = document.querySelectorAll('[data-automation-id="questionItem"]');

  items.forEach(function(el) {
    var headingEl = el.querySelector('[role="heading"], h2, h3') || el.querySelector('[aria-label]');
    var title = textOf(headingEl) || textOf(el).slice(0, 150);
    var ta = detectTypeAndOptions(el);
    if (ta.type && title) out.push({ index: out.length, title: title, type: ta.type, options: ta.options });
  });

  if (out.length === 0) {
    // フォールバック: 見出し要素 + aria属性ベースの探索
    var heads = document.querySelectorAll('h2, h3, [role="heading"]');
    heads.forEach(function(h) {
      var title = textOf(h);
      if (!title || title.length < 2) return;
      var scope = h.closest('div') || h.parentElement;
      if (!scope) return;
      var ta = detectTypeAndOptions(scope);
      if (ta.type) out.push({ index: out.length, title: title, type: ta.type, options: ta.options });
    });
  }

  return out;
}

// 2026-08-13 実機テストで発覚: 「製造者の住所（メーカー住所）」のような質問が、
// address（住所）ではなく先に定義されていたmaker（製造者）グループに誤って
// マッチしていた（fedexMatchFieldKeyは最初にマッチしたグループで即returnするため、
// マッチ順序＝優先順位になる）。addressをmakerより前に置くことで、「住所」または
// 「address」という語を含む質問は常にaddressへ、それを含まない「製造者の会社名」等の
// 質問は従来どおりmakerへ解決されるようにした。他グループの相対順は変えていない。
var FEDEX_FIELD_KEYWORDS = [
  { key: 'awb',      patterns: ['運送状', 'awb', 'waybill'] },
  { key: 'email',    patterns: ['メール', 'email', 'mail'] },
  { key: 'textile',  patterns: ['繊維', 'textile'] },
  { key: 'address',  patterns: ['住所', 'address'] },
  { key: 'maker',    patterns: ['会社名', '製造者', 'メーカー', 'manufacturer', 'company'] },
  { key: 'materials',patterns: ['材質', '素材', 'material'] },
  { key: 'name',     patterns: ['製品名', '品名', 'product name'] },
  { key: 'use',      patterns: ['用途', 'purpose'] },
  { key: 'hts',      patterns: ['hsコード', 'htsコード', 'hs code', 'hts code', 'hs番号'] }
];

/** フォームの質問タイトルをキーワードマッチで回答種別に対応付ける。一致しなければ null。 */
function fedexMatchFieldKey(title) {
  var t = (title || '').toLowerCase();
  for (var i = 0; i < FEDEX_FIELD_KEYWORDS.length; i++) {
    var group = FEDEX_FIELD_KEYWORDS[i];
    for (var j = 0; j < group.patterns.length; j++) {
      if (t.indexOf(group.patterns[j].toLowerCase()) !== -1) return group.key;
    }
  }
  return null;
}

function fedexComputeAnswerValue(fieldKey) {
  var items = state.fedex.items;
  switch (fieldKey) {
    case 'awb':
      return fedexNormalizeValue(document.getElementById('fedexAwb').value).replace(/[^0-9]/g, '');
    case 'name':
      return fedexFormatMultiValue(items.map(function(i) { return i.name_en; }));
    case 'use':
      return fedexFormatMultiValue(items.map(function(i) { return i.use_en; }));
    case 'materials':
      return fedexFormatMultiValue(items.map(function(i) { return i.materials_en; }));
    case 'maker':
      return fedexFormatMultiValue(items.map(function(i) { return i.maker_name_en; }));
    case 'address':
      return fedexFormatMultiValue(items.map(function(i) { return i.maker_address_en; }));
    case 'hts':
      return fedexFormatMultiValue(items.map(function(i) { return i.hts_candidate; }));
    case 'email':
      return fedexNormalizeValue(document.getElementById('fedexRecipientEmail').value) || '/';
    case 'textile':
      return items.some(function(i) { return i.is_textile === 'yes'; }) ? 'はい' : 'いいえ';
    default:
      return '';
  }
}

/** ラジオの選択肢文字列配列の中から、計算済みの答え（'はい'/'いいえ'）に対応する
 *  選択肢のラベル文字列を探す（"Yes"/"No" 表記にも対応）。見つからなければ空文字。 */
function fedexPickRadioOption(options, computedValue) {
  if (!options || !options.length) return '';
  var wantYes = (computedValue === 'はい' || /^yes$/i.test(computedValue));
  var wantNo  = (computedValue === 'いいえ' || /^no$/i.test(computedValue));
  for (var i = 0; i < options.length; i++) {
    var o = options[i];
    var ol = o.toLowerCase();
    if (wantYes && (ol.indexOf('yes') !== -1 || o.indexOf('はい') !== -1)) return o;
    if (wantNo && (ol.indexOf('no') !== -1 || o.indexOf('いいえ') !== -1)) return o;
  }
  return '';
}

function fedexBuildMapping(questions) {
  var mapping = questions.map(function(q) {
    var fieldKey = fedexMatchFieldKey(q.title);
    var value = '';
    var matched = false;
    if (fieldKey) {
      var computed = fedexComputeAnswerValue(fieldKey);
      if (q.type === 'radio') {
        value = fedexPickRadioOption(q.options, computed);
        matched = !!value;
      } else {
        value = computed;
        matched = !!value;
      }
    }
    return { title: q.title, type: q.type, options: q.options || [], fieldKey: fieldKey, value: value, matched: matched, edited: false };
  });
  state.fedex.mapping = mapping;
  fedexRenderMappingTable();
}

/** 対応表画面に入るとき、タブの再読み取りはせずキャッシュ済みの state.fedex.formQuestions
 *  に対応する state.fedex.mapping の回答値だけを現在の入力データ（AWB欄・品目リスト・
 *  メール欄等）から再計算する（fedexBuildMappingの値計算ロジックを再実行）。
 *  2026-08-14 対応: fedexGoToMappingが対応表既存時にfedexRenderMappingTable(true)で
 *  保存済みの表を再表示するだけで値を再計算していなかったため、AWB・製造会社・住所を
 *  入力してから対応表画面に進んでも古い（空の）値のまま「手持ちデータがありません」と
 *  表示され続けるバグの修正。
 *  ユーザーが対応表画面のセルを手編集した行（edited===true）は上書きせずそのまま残す。
 *  戻り値: 非edited行のいずれかでvalueまたはmatchedが変化していればtrue。 */
function fedexRecomputeMapping() {
  var changed = false;
  state.fedex.mapping = state.fedex.mapping.map(function(row) {
    if (row.edited) return row;
    var fieldKey = row.fieldKey;
    var value = '';
    var matched = false;
    if (fieldKey) {
      var computed = fedexComputeAnswerValue(fieldKey);
      if (row.type === 'radio') {
        value = fedexPickRadioOption(row.options, computed);
        matched = !!value;
      } else {
        value = computed;
        matched = !!value;
      }
    }
    if (value !== row.value || matched !== row.matched) changed = true;
    return { title: row.title, type: row.type, options: row.options, fieldKey: fieldKey, value: value, matched: matched, edited: false };
  });
  return changed;
}

/** 対応表テーブル（state.fedex.mapping）を描画する。
 *  preserveGate=true の場合、確認チェック（fedexMappingConfirmCheck）・書き込みボタンの
 *  有効/無効状態を変更しない（2026-08-13 対応: 品目リストへ戻って何も読み取り直さずに
 *  対応表画面へ戻ってきた再表示のケースで使う。内容は変わっていないため、
 *  ユーザーが既に入れたチェックを黙って外さない）。
 *  省略時（新規読み取り・再読み取りで対応表の内容が変わった場合）は従来どおりリセットする。 */
function fedexRenderMappingTable(preserveGate) {
  var tableEl = document.getElementById('fedexMappingTable');
  tableEl.innerHTML = '';

  state.fedex.mapping.forEach(function(row, idx) {
    var tr = document.createElement('tr');
    var tdL = document.createElement('td');
    tdL.className = 'tsca-confirm-label';
    tdL.textContent = row.title;

    var tdV = document.createElement('td');
    tdV.className = 'tsca-confirm-value';

    if (!row.matched) {
      var note = document.createElement('div');
      note.className = 'fedex-mapping-nodata';
      note.textContent = '手持ちデータがありません。手入力してください。';
      tdV.appendChild(note);
    }

    if (row.type === 'radio') {
      var sel = document.createElement('select');
      sel.className = 'fedex-mapping-input';
      var emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '-- 選択してください --';
      sel.appendChild(emptyOpt);
      row.options.forEach(function(o) {
        var opt = document.createElement('option');
        opt.value = o;
        opt.textContent = o;
        if (o === row.value) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', function() { state.fedex.mapping[idx].value = this.value; state.fedex.mapping[idx].edited = true; });
      tdV.appendChild(sel);
    } else {
      var ta = document.createElement('textarea');
      ta.className = 'fedex-mapping-input';
      ta.rows = 2;
      ta.value = row.value;
      ta.addEventListener('input', function() { state.fedex.mapping[idx].value = this.value; state.fedex.mapping[idx].edited = true; });
      tdV.appendChild(ta);
    }

    tr.appendChild(tdL);
    tr.appendChild(tdV);
    tableEl.appendChild(tr);
  });

  if (!preserveGate) {
    var checkEl = document.getElementById('fedexMappingConfirmCheck');
    checkEl.checked = false;
    document.getElementById('fedexWriteBtn').disabled = true;
  }
}

/** フォームの質問を読み取り、成功時のみ対応表を作り直す。
 *  2026-08-13 対応: 以前はタブ不一致・読み取り失敗などのどの失敗経路でも
 *  state.fedex.formQuestions/mapping を問答無用でnullに破棄していたため、
 *  一度作成した対応表がフォームタブを閉じただけで消え、後から見返せなくなる実害があった。
 *  失敗時はエラーメッセージを表示するのみとし、既存のformQuestions/mapping・
 *  画面に表示中の対応表テーブル・確認チェック状態には一切触れない（黙って消さない）。
 *  新しい質問が読み取れた（成功した）場合のみ state.fedex.formQuestions を差し替え、
 *  fedexBuildMapping() 経由で対応表とテーブルを作り直す（このときは意図的に
 *  確認チェック・書き込みボタンをリセットする＝fedexRenderMappingTableの既定動作）。
 *  「質問を読み取り直す」ボタン（fedexRereadBtn）は引き続きこの関数を直接呼ぶため、
 *  明示的な再読み取りの入口として機能する。 */
function fedexReadFormQuestions() {
  var msgEl = document.getElementById('fedexMappingMsg');
  showMessage(msgEl, 'info', 'フォームの質問を読み取り中…');

  chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
    if (!tabs || !tabs[0]) { showMessage(msgEl, 'error', 'タブが見つかりません。'); return; }
    var tab = tabs[0];
    var hostname = '';
    try { hostname = new URL(tab.url).hostname; } catch (e) {}
    if (hostname !== 'forms.cloud.microsoft' && hostname !== 'forms.office.com') {
      showMessage(msgEl, 'error', 'FedExのフォームページが前面のタブに開かれていません。フォームのページを開いてからもう一度押してください');
      return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: fedexReadQuestionsFunc
    }, function(results) {
      if (chrome.runtime.lastError) { showMessage(msgEl, 'error', chrome.runtime.lastError.message); return; }
      var questions = (results && results[0] && results[0].result) || [];
      if (!questions.length) {
        showMessage(msgEl, 'error', 'フォームを読み取れませんでした。ページを開いた状態でもう一度お試しください。');
        return;
      }
      msgEl.style.display = 'none';
      state.fedex.formQuestions = questions;
      fedexBuildMapping(questions);
    });
  });
}

// ---------------------------------------------------------
// フォームへの書き込み
// ---------------------------------------------------------

/** 対応表の内容をFedExフォーム（Microsoft Forms）のページへ書き込む。chrome.scripting.executeScript
 *  で対象タブに対して実行するため、クロージャを持たない独立関数として定義している。
 *  fedexReadQuestionsFuncと同じ検出ロジックで質問タイトルから要素を再特定してから値を書き込む。
 *
 *  【重要】送信ボタン（submit等）には一切触れない。送信ボタンを探すコード・セレクタは
 *  この関数を含め、この機能のどこにも実装していない（下部のコメント参照）。 */
function fedexWriteAnswersFunc(payload) {
  function textOf(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }

  function detectTypeAndOptions(container) {
    var type = null;
    var options = [];
    var radioEls = container.querySelectorAll('[role="radio"], input[type="radio"]');
    if (radioEls.length) {
      type = 'radio';
      radioEls.forEach(function(r) {
        var lbl = r.getAttribute('aria-label');
        if (!lbl) lbl = r.getAttribute('value') || r.getAttribute('data-automation-value');
        if (!lbl) {
          var labelEl = r.closest('label');
          if (labelEl) lbl = textOf(labelEl);
        }
        if (!lbl && r.parentElement) lbl = textOf(r.parentElement);
        lbl = (lbl || '').trim();
        if (lbl) options.push({ label: lbl, el: r });
      });
    } else {
      var textInput = container.querySelector('[data-automation-id="textInput"], textarea, input[type="text"], input[type="email"], input[type="number"], input[type="tel"], input:not([type])');
      if (textInput) type = 'text';
    }
    return { type: type, options: options, textInput: container.querySelector('[data-automation-id="textInput"], textarea, input[type="text"], input[type="email"], input[type="number"], input[type="tel"], input:not([type])') };
  }

  function collectContainers() {
    var list = [];
    var items = document.querySelectorAll('[data-automation-id="questionItem"]');
    items.forEach(function(el) {
      var headingEl = el.querySelector('[role="heading"], h2, h3') || el.querySelector('[aria-label]');
      var title = textOf(headingEl) || textOf(el).slice(0, 150);
      var ta = detectTypeAndOptions(el);
      if (ta.type && title) list.push({ title: title, ta: ta });
    });
    if (list.length === 0) {
      var heads = document.querySelectorAll('h2, h3, [role="heading"]');
      heads.forEach(function(h) {
        var title = textOf(h);
        if (!title || title.length < 2) return;
        var scope = h.closest('div') || h.parentElement;
        if (!scope) return;
        var ta = detectTypeAndOptions(scope);
        if (ta.type) list.push({ title: title, ta: ta });
      });
    }
    return list;
  }

  function setNativeValue(el, value) {
    var proto = (el.tagName === 'TEXTAREA') ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  var containers = collectContainers();
  var results = [];

  payload.forEach(function(row) {
    var match = null;
    for (var i = 0; i < containers.length; i++) {
      if (containers[i].title === row.title) { match = containers[i]; break; }
    }
    if (!match) {
      results.push({ title: row.title, success: false, value: row.value, reason: 'フォーム上に該当する質問が見つかりませんでした（ページの表示が変わった可能性があります）。' });
      return;
    }
    if (!row.value) {
      results.push({ title: row.title, success: false, value: row.value, reason: '値が空のため書き込みをスキップしました。' });
      return;
    }
    try {
      if (row.type === 'radio') {
        var target = null;
        for (var j = 0; j < match.ta.options.length; j++) {
          if (match.ta.options[j].label === row.value) { target = match.ta.options[j].el; break; }
        }
        if (!target) {
          results.push({ title: row.title, success: false, value: row.value, reason: '選択肢の中に一致する項目が見つかりませんでした。' });
          return;
        }
        target.click();
        results.push({ title: row.title, success: true, value: row.value });
      } else {
        var input = match.ta.textInput;
        if (!input) {
          results.push({ title: row.title, success: false, value: row.value, reason: '入力欄が見つかりませんでした。' });
          return;
        }
        input.focus();
        setNativeValue(input, row.value);
        input.blur();
        results.push({ title: row.title, success: true, value: row.value });
      }
    } catch (e) {
      results.push({ title: row.title, success: false, value: row.value, reason: '書き込み中にエラーが発生しました: ' + (e && e.message ? e.message : String(e)) });
    }
  });

  return results;
  // ↑ ここまでの処理に、送信ボタン（submit / 送信 等）を探す・クリックするコードは
  // 一切含まれていない。このファイル全体でも同様（フォーム送信の自動化は行わない）。
}

function fedexWriteToForm() {
  var msgEl = document.getElementById('fedexMappingMsg');
  showMessage(msgEl, 'info', '書き込み中…');

  chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
    if (!tabs || !tabs[0]) { showMessage(msgEl, 'error', 'タブが見つかりません。'); return; }
    var tab = tabs[0];
    var hostname = '';
    try { hostname = new URL(tab.url).hostname; } catch (e) {}
    if (hostname !== 'forms.cloud.microsoft' && hostname !== 'forms.office.com') {
      showMessage(msgEl, 'error', '書き込み先がMicrosoft Formsのページではありません。FedExフォームのタブを開いた状態で実行してください');
      return;
    }
    var payload = state.fedex.mapping.map(function(row) {
      return { title: row.title, type: row.type, value: row.value };
    });
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: fedexWriteAnswersFunc,
      args: [payload]
    }, function(results) {
      if (chrome.runtime.lastError) { showMessage(msgEl, 'error', chrome.runtime.lastError.message); return; }
      var writeResults = (results && results[0] && results[0].result) || [];
      msgEl.style.display = 'none';
      state.fedex.writeResults = writeResults;
      state.fedex.completed = true;
      fedexRenderResults(writeResults);
      showFedexSub('fedexSubResult');
    });
  });
}

function fedexRenderResults(results) {
  var listEl = document.getElementById('fedexResultList');
  listEl.innerHTML = '';
  results.forEach(function(r) {
    var row = document.createElement('div');
    row.className = 'fedex-result-row ' + (r.success ? 'fedex-result-ok' : 'fedex-result-fail');

    var titleEl = document.createElement('div');
    titleEl.className = 'fedex-result-title';
    titleEl.textContent = (r.success ? '✓ ' : '✗ ') + r.title;
    row.appendChild(titleEl);

    if (!r.success) {
      var reasonEl = document.createElement('div');
      reasonEl.className = 'fedex-result-reason';
      reasonEl.textContent = r.reason || '書き込みに失敗しました。';
      row.appendChild(reasonEl);

      var valueEl = document.createElement('div');
      valueEl.className = 'fedex-result-value';
      valueEl.textContent = r.value || '';
      row.appendChild(valueEl);

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-xs';
      copyBtn.textContent = 'コピー';
      copyBtn.addEventListener('click', function() {
        var text = r.value || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function() {
            copyBtn.textContent = 'コピーしました';
            setTimeout(function() { copyBtn.textContent = 'コピー'; }, 1500);
          }).catch(function() {
            copyBtn.textContent = 'コピー失敗';
          });
        }
      });
      row.appendChild(copyBtn);
    }

    listEl.appendChild(row);
  });
}

// ---------------------------------------------------------
// 画面遷移・完了処理
// ---------------------------------------------------------
/** 品目リスト画面から対応表画面へ進む。
 *  2026-08-13 対応: 以前は毎回 fedexReadFormQuestions() を強制実行しており、
 *  フォームタブが前面にない（品目編集のため他タブ・他画面を見ている等）だけで
 *  既に作成済みの対応表が丸ごと破棄され、後戻りできなくなる実害があった。
 *  state.fedex.mapping が既にあれば再読み取りはせず、既存の質問セット
 *  （state.fedex.formQuestions）に対して回答値だけを現在の入力データから
 *  再計算する（fedexRecomputeMapping。タブへは一切アクセスしない）。
 *  2026-08-14 対応: 上記の再描画のみでは、対応表を一度作った後にAWB・製造会社・
 *  住所欄を入力しても値が古い（空の）まま残るバグがあったため、この再計算を追加した。
 *  ユーザーが対応表画面で手編集したセルはfedexRecomputeMapping内でedited判定により
 *  上書きされない。再計算の結果いずれかの値が変わった場合は
 *  fedexRenderMappingTable()（確認ゲートをリセット）、変わらなければ
 *  fedexRenderMappingTable(true)（確認チェック・書き込みボタンの状態を維持）で描画する。
 *  「質問を読み取り直す」ボタン（fedexReadFormQuestionsを直接呼ぶ）は引き続き
 *  タブから質問ごと再読み取りする明示的な入口として機能し、その場合は
 *  fedexBuildMapping経由で対応表が作り直され、確認ゲートも従来どおりリセットされる。
 *  対応表がまだ無い（初回）場合は従来どおり読み取りから行う。 */
function fedexGoToMapping() {
  fedexCommitItemDraft(); // 下書きが残っていれば先に品目リストへ確定する
  fedexHideMakerPanels(); // 確定の成否にかかわらず、対応表画面へ遷移する前にメーカー関連パネルを必ず閉じる
  showFedexSub('fedexSubMapping');
  if (state.fedex.mapping) {
    var msgEl = document.getElementById('fedexMappingMsg');
    if (msgEl) msgEl.style.display = 'none';
    var changed = fedexRecomputeMapping();
    fedexRenderMappingTable(!changed);
    return;
  }
  fedexReadFormQuestions();
}

/** フォーム書き込み結果を表示済みの状態で「ホームへ」を選んだ場合の完全クリア
 *  （TSCA機能のtscaClearAfterCompleteと同じ扱い）。 */
function fedexClearAfterComplete() {
  state.fedex.items = [];
  state.fedex.editingIndex = null;
  state.fedex.formQuestions = null;
  state.fedex.mapping = null;
  state.fedex.writeResults = null;
  state.fedex.completed = false;

  var awbEl = document.getElementById('fedexAwb');
  if (awbEl) awbEl.value = '';
  var emailEl = document.getElementById('fedexRecipientEmail');
  if (emailEl) emailEl.value = '/';
  fedexClearDraftItemFields();
  fedexRenderItemList();
  fedexUpdateAddItemBtnLabel();
  var tableEl = document.getElementById('fedexMappingTable');
  if (tableEl) tableEl.innerHTML = '';
  var resultEl = document.getElementById('fedexResultList');
  if (resultEl) resultEl.innerHTML = '';
  showFedexSub('fedexSubItems');
}

function fedexStartOver() {
  fedexClearAfterComplete();
  showSection('sectionHome');
}

// ---------------------------------------------------------
// イベント登録
// ---------------------------------------------------------
window.addEventListener('load', function() {
  document.getElementById('fedexHomeBtn').addEventListener('click', function() {
    showSection('sectionFedex');
    showFedexSub('fedexSubItems');
  });

  document.getElementById('fedexBackHome').addEventListener('click', function() {
    if (state.fedex.completed) fedexClearAfterComplete();
    showSection('sectionHome');
  });

  document.getElementById('fedexAwb').addEventListener('input', function() {
    this.value = this.value.replace(/[^0-9]/g, '').slice(0, 12);
  });

  document.getElementById('fedexAddFromPageBtn').addEventListener('click', fedexRunAiFromActivePage);
  document.getElementById('fedexAddFromUrlBtn').addEventListener('click', fedexRunAiFromUrl);

  document.getElementById('fedexItemMakerName').addEventListener('blur', function() {
    var name = this.value;
    document.getElementById('fedexMakerUnknownHint').style.display = 'none';
    if (!fedexNormalizeValue(name)) {
      document.getElementById('fedexMakerLookupMsg').style.display = 'none';
      return;
    }
    fedexLookupMaker(name, function(found) { fedexApplyMakerLookupResult(found); });
  });

  document.getElementById('fedexAskAiMakerBtn').addEventListener('click', fedexAskAiForMaker);
  document.getElementById('fedexPickMakerListBtn').addEventListener('click', fedexShowMakerList);
  document.getElementById('fedexMakerListCloseBtn').addEventListener('click', function() {
    document.getElementById('fedexMakerListPanel').style.display = 'none';
  });
  document.getElementById('fedexUnknownMakerBtn').addEventListener('click', fedexSetMakerUnknown);
  document.getElementById('fedexItemMakerAddress').addEventListener('input', function() {
    // 補完された住所を人が手で編集した場合は「辞書一致」扱いを解除する
    // （品目リストへの追加時にカスタムメーカー辞書へ保存する対象になる）。
    state.fedex.makerAddressSource = 'manual';
  });

  document.getElementById('fedexAskAiAddressBtn').addEventListener('click', fedexAskAiForAddress);
  document.getElementById('fedexAiAddressConfirm').addEventListener('change', function() {
    if (this.checked && state.fedex.aiAddressCandidate) {
      document.getElementById('fedexItemMakerAddress').value = state.fedex.aiAddressCandidate;
      state.fedex.makerAddressSource = 'manual';
      var noteEl = document.getElementById('fedexMakerSourceNote');
      noteEl.textContent = 'AI候補（未検証・ユーザー確認済み）';
      noteEl.style.display = '';
    }
  });
  document.getElementById('fedexVerifyOfficialBtn').addEventListener('click', function() {
    var makerName = fedexNormalizeValue(document.getElementById('fedexItemMakerName').value);
    if (!makerName) return;
    var url = 'https://www.google.com/search?q=' + encodeURIComponent(makerName + ' 公式サイト 住所');
    chrome.tabs.create({ url: url });
  });

  document.getElementById('fedexAddItemBtn').addEventListener('click', function() {
    var msgEl = document.getElementById('fedexAiMsg');
    var committed = fedexCommitItemDraft();
    // 2026-08-13対応: fedexCommitItemDraft()はtrue（成功）以外に、年齢表記の機械ガードで
    // ブロックした場合は具体的なエラーメッセージ文字列を返す（品目名が空のときはfalse）。
    // 文字列ならそのままエラー表示に使い、falseの場合は従来どおりの汎用メッセージにする。
    if (committed !== true) {
      showMessage(msgEl, 'error', (typeof committed === 'string' && committed) || '品目名（英語）を入力してから追加してください。');
      return;
    }
    msgEl.style.display = 'none';
  });
  document.getElementById('fedexCancelEditItemBtn').addEventListener('click', fedexCancelEditItem);

  document.getElementById('fedexGoToMappingBtn').addEventListener('click', fedexGoToMapping);
  document.getElementById('fedexRereadBtn').addEventListener('click', fedexReadFormQuestions);
  document.getElementById('fedexBackToItemsBtn').addEventListener('click', function() {
    showFedexSub('fedexSubItems');
  });

  document.getElementById('fedexMappingConfirmCheck').addEventListener('change', function() {
    document.getElementById('fedexWriteBtn').disabled = !this.checked;
  });
  document.getElementById('fedexWriteBtn').addEventListener('click', fedexWriteToForm);

  document.getElementById('fedexStartOverBtn').addEventListener('click', fedexStartOver);

  // 品目入力サブ画面のどれかの欄を編集した時点で「書き込み完了」フラグを解除する
  // （TSCA機能の同様の保険と同じ考え方。編集済みの内容が「ホームへ」で黙って
  // クリアされる事故を防ぐ）。
  var fedexItemsSub = document.getElementById('fedexSubItems');
  if (fedexItemsSub) {
    ['input', 'change'].forEach(function(evt) {
      fedexItemsSub.addEventListener(evt, function() { state.fedex.completed = false; });
    });
  }
});

// =========================================================
// CPSC書類（Goods Not Registered / FedEx）機能（v1.7.0で追加）
//
// FedExの「CPSC Goods Not Registered」様式（data/cpsc_gnr_template.pdf）に
// Option A（この商品はCPSCの規制対象ではない・免責）＋ Intended use code 130.000 の
// 固定運用で記入する。この様式はAcroFormフィールドを持つ記入可能PDFであり、
// TSCA機能（座標へのテキスト焼き付け・フラット化）とは異なり、pdf-lib の
// フォームAPI（form.getTextField/getCheckBox）で値を書き込む。flatten はしない
// （受け取り側で編集可能なまま残す）。
//
// 記入するのはOption A運用に必要な項目のみ（Tracking number / date / Option A
// チェック / Intended use code / Description / Part V Submitter情報）。
// Part II〜IVおよび署名欄（41 = 'Text1'）、Option B、'undefined'（Noncommercial）は
// 一切触らない。
//
// 既存機能（HSコード分析・TSCA・Watch Worksheet・FedEx貨物フォーム入力）の
// コード・関数は一切変更していない。showSection()のsections配列への
// 'sectionGnr'追加のみ、既存の統合パターンを踏襲している。
//
// 関数・IDの接頭辞は gnr / Gnr で統一する（既存の cpsc 接頭辞はCPSC判定
// ウィザードが使用中のため、衝突を避けて gnr を使う）。
// サブビューの切り替えクラスは既存の .tsca-sub を再利用しない（panel.cssの
// コメント参照）。独自の .gnr-sub を使う。
// =========================================================

state.gnr = {
  templateLoaded: false,
  templateVersion: null, // 'submitter'(旧版)|'certifier'(新版)|null(未判別)。
                          // gnrUpdateTemplateStatus()が実際に読み込んだ様式PDFから
                          // 判別してキャッシュする（2026-09-25対応）。
  form: null,     // 確認画面へ進んだ時点のスナップショット
  completed: false // PDFダウンロード成功済みフラグ。trueのまま「ホームへ」を押すとフォームを完全クリアする
                    // （TSCA機能のstate.tsca.completedと同じ扱い）。
};

/** 様式PDFの版対応（2026-09-25追加、同日中に候補名リスト方式へ再改修）。
 *
 *  FedExのCPSC Goods Not Registered様式は、実測で確認できているだけで
 *  フィールド名の異なる3つの変種が存在する:
 *   1) 'submitter'（旧版。同梱テンプレートdata/cpsc_gnr_template_v1_submitter.pdfが
 *      該当。Part Vの呼称・フィールド名とも"Submitter"、35〜40番）。
 *   2) 'certifier'・中井さん提供版（"CPSC Form Not Registered 日本語訳付(4).pdf"。
 *      Part V見出しは"CERTIFIER INFORMATION"、フィールド名も'34 Certifier Company
 *      Name'等"Certifier"表記、34〜39番）。
 *   3) 'certifier'・FedEx公式APAC版（official_apac_gnr.pdf、2026-09-25入手、
 *      md5=863f808010b0e47e61b99e2233e16ab0）。見た目は2)と同じ現行レイアウト
 *      （Part V見出しも"CERTIFIER INFORMATION"）だが、内部フィールド名は
 *      '34 Submitter Company Name'等、表示上は"CERTIFIER"なのに内部名は
 *      "Submitter"のままという第3の変種。
 *  当初の実装（版ごとに固定のフィールド名マップを1つだけ持つ
 *  GNR_FIELD_SUBMITTER/GNR_FIELD_CERTIFIER方式）は、この3)を「未知の様式」として
 *  null判定・差し替え拒否してしまうことを実測で確認した
 *  （改修前コードで確認: gnrDetectFormVersion(officialDoc) === null）。
 *  そのため、「版ごとに固定のフィールド名マップを1つ持つ」方式から、「論理項目
 *  （tracking・companyNameなど）ごとに、既知の変種の実測フィールド名を候補として
 *  並べ、実際に読み込んだ様式のAcroFormフィールド名一覧との完全一致（部分一致・
 *  大文字小文字無視はしない＝誤った欄への書き込みを防ぐ）で解決する」方式
 *  （GNR_FIELD_CANDIDATES / gnrResolveFieldMap）に変更した。
 *
 *  必須論理項目（GNR_REQUIRED_LOGICAL_FIELDS）が1つでも候補名のどれとも一致
 *  しなければ、様式全体を判別不能（version: null）として安全側（差し替え拒否・
 *  生成中断）に倒す（フェイルクローズ、方針自体は変更なし）。
 *
 *  バージョンラベルは従来どおり'submitter'/'certifier'の2種類のまま（中井さん提供版・
 *  公式APAC版はどちらも'certifier'として扱い、文字数上限・ページ全コピー等の挙動は
 *  共通）。判定基準: companyNameが旧版の'35 Submitter company name'に一致すれば
 *  'submitter'、それ以外（34番始まりの現行レイアウトなら内部名がSubmitter/Certifier
 *  いずれの表記でも）は'certifier'。
 *
 *  Description欄幅の実測（pypdf、2026-09-25、いずれもOption A側）:
 *    中井さん提供版: 156.24pt（rect x=101.4〜257.64）
 *    公式APAC版:     155.88pt（rect x=101.88〜257.76、差はわずか0.36pt）
 *  ほぼ同一のため、GNR_DESCRIPTION_*_CERTIFIER定数（30字/35字、下記参照）は
 *  変更せず両方の'certifier'変種で共通利用する。
 *  Option A/B rect実測（pypdf、公式APAC版）:
 *    Option A rect = [54.0, 650.4, 66.12, 661.32]（中井さん提供版と同一）
 *    Option B rect = [320.64, 652.56, 332.76, 663.48]（中井さん提供版と同一）
 *    Intended Use Code(無印) = [130.32, 633.72, 258.48, 648.84]（左列＝Option A側）
 *    Description(無印)       = [101.88, 614.88, 257.76, 630.0]（左列＝Option A側）
 *  中井さん提供版と同じ「無印＝Option A側、"_2"＝Option B側」というレイアウトで
 *  あることを、pdftoppmでレンダリングしたPNGでも目視確認済み。 */
var GNR_FIELD_CANDIDATES = {
  tracking:    ['Tracking number', 'Tracking Number'],
  date:        ['date', 'Date MMDDYYYY', 'Date'],
  optionA:     ['Option A  product is not regulated by this agency', 'Option A  Product is not regulated by this agency'],
  intendedUse: ['Intended use code', 'Intended Use Code'],
  description: ['Description'],
  companyName: ['35 Submitter company name', '34 Certifier Company Name', '34 Submitter Company Name'],
  title:       ['36 Submitter title', '35 Certifier Title', '35 Submitter Title'],
  name:        ['37 Submitter name', '36 Certifier Name', '36 Submitter Name'],
  phone:       ['38 Submitter phone number', '37 Certifier Phone Number', '37 Submitter Phone Number'],
  email:       ['39 Submitter email address', '38 Certifier Email Address', '38 Submitter Email Address'],
  date40:      ['40 Date', '39 Date MMDDYYYY', '39 Date']
};

/** この機能が実際に書き込む必須論理項目（差し替え候補PDFの検証で使う。1つでも
 *  候補名のどれとも一致しなければ様式全体を判別不能扱いにする＝フェイルクローズ）。 */
var GNR_REQUIRED_LOGICAL_FIELDS = ['tracking', 'optionA', 'intendedUse', 'description', 'companyName'];

/** 必須論理項目が未解決のときにユーザー向けエラーに表示する日本語ラベル
 *  （gnrMissingRequiredFieldsが使う）。 */
var GNR_REQUIRED_FIELD_LABELS = {
  tracking: 'Tracking number',
  optionA: 'Option A（免責チェックボックス）',
  intendedUse: 'Intended use code',
  description: 'Description',
  companyName: '会社名（Submitter/Certifier company name）'
};

/** フィールド名の配列（AcroFormから実測した名前一覧）を、論理項目ごとの候補名リスト
 *  （GNR_FIELD_CANDIDATES）と完全一致で照合し、実際に書き込むべき具体的なフィールド名
 *  マップを解決する（pdf-libのdocに非依存にしてテストを容易にするため分離）。
 *  各論理項目について、候補配列の先頭から順にnamesに含まれる最初の1件を採用する
 *  （部分一致・大文字小文字無視はしない＝誤った欄への書き込みを防ぐ）。
 *  必須論理項目（GNR_REQUIRED_LOGICAL_FIELDS）が1つでも解決できなければ、
 *  { version: null, map: null, missingRequired: [...] } を返す（安全側）。
 *
 *  系統（版）整合性チェック（2026-09-25追加）: GNR_FIELD_CANDIDATESの各候補配列は
 *  「配列index 0 = submitter系統（旧版）、index 1以降 = certifier系統（現行版。
 *  中井さん提供版・公式APAC版など内部フィールド名の実装違いはすべて'certifier'に
 *  丸める）」という並び順で書かれている。必須論理項目のうちdescription以外
 *  （tracking/optionA/intendedUse/companyName。descriptionは3変種すべてで同一の
 *  'Description'という文字列のため系統を判別できず対象外とする）について、
 *  実際に一致した候補の系統がすべて揃っているかを確認し、揃っていなければ
 *  （＝submitter系統のフィールドとcertifier系統のフィールドが混在した、想定外の
 *  破損・偽装テンプレート等）version: null で拒否する（フェイルクローズ）。
 *  実在する3変種（旧版・中井さん提供版・公式APAC版）はいずれも内部で系統が
 *  一貫しているため、この整合性チェックで正規の様式が誤って拒否されることはない
 *  （各変種でのgnrResolveFieldMap()の実測結果はtest_gnr_versions.js参照）。
 *
 *  版の判定はcompanyNameの系統をそのまま採用する: companyNameが旧版の
 *  '35 Submitter company name' に一致していれば'submitter'、それ以外（現行版の
 *  いずれの実装違いでも）は'certifier'。
 *  戻り値: { version: 'submitter'|'certifier'|null, map: {...}|null, missingRequired: [...] }。 */
function gnrResolveFieldMap(names) {
  var map = {};
  var matchedIndex = {}; // 各論理項目について、どの候補（配列index）で一致したか（-1=未解決）
  Object.keys(GNR_FIELD_CANDIDATES).forEach(function(key) {
    var candidates = GNR_FIELD_CANDIDATES[key];
    var found = null;
    var idx = -1;
    for (var i = 0; i < candidates.length; i++) {
      if (names.indexOf(candidates[i]) !== -1) { found = candidates[i]; idx = i; break; }
    }
    map[key] = found;
    matchedIndex[key] = idx;
  });

  var missingRequired = GNR_REQUIRED_LOGICAL_FIELDS.filter(function(key) { return !map[key]; });
  if (missingRequired.length) {
    return { version: null, map: null, missingRequired: missingRequired };
  }

  var familyOf = function(key) { return matchedIndex[key] === 0 ? 'submitter' : 'certifier'; };
  var familyCheckKeys = GNR_REQUIRED_LOGICAL_FIELDS.filter(function(key) { return key !== 'description'; });
  var families = familyCheckKeys.map(familyOf);
  var mixed = families.some(function(fam) { return fam !== families[0]; });
  if (mixed) {
    return { version: null, map: null, missingRequired: [] };
  }

  var version = familyOf('companyName');
  return { version: version, map: map, missingRequired: [] };
}

/** フィールド名の配列から様式のバージョンだけを判別する（'submitter'|'certifier'|null）。
 *  gnrResolveFieldMap()の薄いラッパー（テストのしやすさ・既存呼び出し元との互換のため
 *  残す）。 */
function gnrDetectFormVersionFromNames(names) {
  return gnrResolveFieldMap(names).version;
}

/** pdf-libで読み込んだPDFDocumentから様式のバージョンを判別する
 *  （'submitter'|'certifier'|null）。フォーム自体が読めない場合はnull。 */
function gnrDetectFormVersion(doc) {
  try {
    var form = doc.getForm();
    var names = form.getFields().map(function(f) { return f.getName(); });
    return gnrDetectFormVersionFromNames(names);
  } catch (e) {
    return null;
  }
}

/** pdf-libで読み込んだPDFDocumentから、実際に書き込むべき具体的なフィールド名マップを
 *  解決する（{ version, map, missingRequired }）。gnrGeneratePdf()が生成時に使う
 *  （バージョンの判定だけでなく、そのバージョン内でどの実際のフィールド名を使うかも
 *  同時に得られる。中井さん提供版・公式APAC版のように同じ'certifier'でも実際の
 *  フィールド名が異なる変種があるため、gnrDetectFormVersion()だけでは書き込み先が
 *  決まらない）。フォーム自体が読めない場合はversion:null・map:null・
 *  missingRequired:必須論理項目すべて。 */
function gnrResolveFieldMapFromDoc(doc) {
  try {
    var form = doc.getForm();
    var names = form.getFields().map(function(f) { return f.getName(); });
    return gnrResolveFieldMap(names);
  } catch (e) {
    return { version: null, map: null, missingRequired: GNR_REQUIRED_LOGICAL_FIELDS.slice() };
  }
}

/** バージョン識別子を画面表示用の日本語ラベルに変換する。 */
function gnrVersionLabel(version) {
  if (version === 'certifier') return '現行版・Certifier様式';
  if (version === 'submitter') return '旧版・Submitter様式';
  return '様式不明';
}

/** Part V（会社情報欄）の確認画面表示ラベル。様式のバージョンにより呼称・番号が
 *  異なる（旧版=Submitter・35〜40番、新版=Certifier・34〜39番）ため、
 *  state.gnr.templateVersion（gnrUpdateTemplateStatus()が判別・キャッシュ済み、
 *  gnrGeneratePdf()は生成時点の実測結果で上書きする）を経由して切り替える。
 *  未判別（バージョン確認が完了していない等）の場合はsubmitter側を安全側の既定と
 *  して返す（2026-09-25追記: 同梱テンプレートは現在'certifier'＝FedEx公式APAC版
 *  だが、判別未完了時の既定値はバージョンとは独立した設計判断のため据え置く。
 *  表示ラベルのみに影響し、実際の書き込み先フィールド名はgnrGeneratePdf()が
 *  生成時に読み込んだ様式から改めて判別するため、ここでの既定値選択が書き込み
 *  失敗に直結することはない）。 */
function gnrPartVLabels() {
  if (state.gnr.templateVersion === 'certifier') {
    return {
      companyName: '34 Certifier Company Name',
      title: '35 Certifier Title',
      name: '36 Certifier Name',
      phone: '37 Certifier Phone Number',
      email: '38 Certifier Email Address',
      date40: '39 Date'
    };
  }
  return {
    companyName: '35 Submitter company name',
    title: '36 Submitter title',
    name: '37 Submitter name',
    phone: '38 Submitter phone number',
    email: '39 Submitter email address',
    date40: '40 Date'
  };
}

/** Description欄の入力中カウンタ用の目安文字数（2026-08-13 実機テストで発覚した不具合
 *  への対応）。旧実装は様式の欄の実寸を無視した固定120字上限だったが、実際の様式PDFの
 *  Description欄は247.9x15.0pt・DA既定12ptで、12ptでは約40字、フォントサイズを
 *  下限（GNR_FIT_MIN_FONT_SIZE=8pt）まで縮小しても英語の一般的な文章で約70字までしか
 *  収まらないことを pdf-lib の font.widthOfTextAtSize で実測して確認した。この定数は
 *  入力中カウンタの「目安」表示にのみ使う（タイピングを止めない）。実際に欄へ収まるかの
 *  最終判定・生成ブロックは gnrGeneratePdf() が実際に読み込んだ様式PDFの欄の実寸を使って
 *  行う（gnrFitFontSize）ため、差し替え様式で欄の幅が違っても正しく判定される。 */
var GNR_DESCRIPTION_GUIDE_MAX = 70;

/** AIに課す厳格な文字数上限（2026-08-13追加）。実機で、Collectible形式＋年齢表記の
 *  導入によりAI生成Descriptionが115字になり、gnrGeneratePdf()の欄幅実測ブロック
 *  （8ptまで縮小しても収まらない）に毎回引っかかってPDF生成まで到達できない不具合が
 *  発生したため、TSCA機能のtscaFinalizeAiTitle()と同じ「AI応答受領後に長すぎたら
 *  1回だけ短縮を再依頼する」仕上げ処理（gnrFinalizeAiDescription）とあわせて導入した。
 *  値の根拠（実測）: 当初案の65は、pdf-libのfont.widthOfTextAtSizeで実測したところ、
 *  典型的な英語表記（例: Sailor Moon・Homura Akemi等の実在キャラ名を使ったCollectible
 *  形式）では65〜68字でもぎりぎり収まる一方、大文字が多い意地悪な商品名
 *  （例: 1語の英大文字ブランド名）では63字時点で既に欄（247.9x15.0pt、8pt時）を
 *  超え始めることを確認した。60ならこの意地悪ケースでも実測22pt以上の余裕がある
 *  ため、65より安全側の60を採用した。この値はgnrAiSystemPrompt()の文字数指示・
 *  gnrShortenDescriptionPrompt()の短縮指示・gnrFinalizeAiDescription()の超過判定の
 *  3箇所すべてで共通に参照する（値がずれないようにするため）。
 *  それでも「収まる保証」ではなく目標値であり、最終的な安全網は変わらず
 *  gnrGeneratePdf()の欄幅実測ブロック（GNR_FIT_MIN_FONT_SIZEまで縮小・生成ブロック）
 *  が担う。
 *  【2026-09-25追記】この70/60という値は様式の'submitter'（旧版）のDescription欄
 *  実寸（247.9x15.0pt）に基づく値であり、以後は「submitter版の上限」という位置づけ
 *  になる。'certifier'（新版）はDescription欄が大幅に狭いため、別途
 *  GNR_DESCRIPTION_GUIDE_MAX_CERTIFIER / GNR_DESCRIPTION_STRICT_MAX_CERTIFIERを持つ。
 *  呼び出し側は必ずgnrDescriptionLimits()（現在アクティブな様式のバージョンに応じて
 *  どちらかを返す）経由で参照し、この2定数・下記2定数を直接参照しない。 */
var GNR_DESCRIPTION_STRICT_MAX = 60;

/** 'certifier'（新版）様式のDescription欄（Option A側）の文字数上限（2026-09-25追加）。
 *  新版のDescription欄（Option A側）は101.4〜257.64pt（幅156.24pt、pypdf実測。
 *  submitter版の247.92ptの約63%）とsubmitter版よりかなり狭いため、submitter版と
 *  同じ60字/70字では収まらない。vendor/pdf-lib.min.jsのHelvetica標準フォントで
 *  widthOfTextAtSizeを実測した結果（8pt、maxWidth=156.24-GNR_FIT_PADDING_X(4)=152.24pt）:
 *    - 典型的な英語表記（例: "Used Goku Figure For Ages 15+"、29字）は
 *      width≈115.1pt（十分な余裕）。
 *    - 大文字が多い意地悪なケース（1語の連続大文字ブランド名を含む）は、
 *      30字でwidth≈136.9pt（余裕15.3pt）、35字でwidth≈154.5ptと欄をわずかに
 *      超え始める。
 *  submitter版の60字選定時と同じ考え方（意地悪ケースでも一定の余裕を残す）で、
 *  certifier版は30字（目安表示は35字）を採用した。それでも収まる保証ではなく
 *  目標値である点、最終安全網がgnrGeneratePdf()の欄幅実測フィット処理（収まらなければ
 *  生成ブロック）である点はsubmitter版と同じ。 */
var GNR_DESCRIPTION_GUIDE_MAX_CERTIFIER = 35;
var GNR_DESCRIPTION_STRICT_MAX_CERTIFIER = 30;

var GNR_DESCRIPTION_LIMITS = {
  submitter: { guideMax: GNR_DESCRIPTION_GUIDE_MAX, strictMax: GNR_DESCRIPTION_STRICT_MAX },
  certifier: { guideMax: GNR_DESCRIPTION_GUIDE_MAX_CERTIFIER, strictMax: GNR_DESCRIPTION_STRICT_MAX_CERTIFIER }
};

/** 現在アクティブな様式PDF（state.gnr.templateVersion、gnrUpdateTemplateStatus()が
 *  判別してキャッシュする）に対応するDescription欄の文字数上限（{guideMax, strictMax}）
 *  を返す。バージョン未判別（初回読み込み中・判別失敗）の場合はsubmitter側（数値の
 *  緩い方）を安全側の既定として返す（2026-09-25追記: 同梱テンプレートは現在
 *  'certifier'＝FedEx公式APAC版だが、この既定値は判別未完了時の一時表示にのみ
 *  影響し、最終的な収まりの判定は常にgnrGeneratePdf()が実際の様式の欄幅を
 *  実測して行うため、ここでの既定値選択が書き込み失敗に直結することはない）。 */
function gnrDescriptionLimits() {
  return GNR_DESCRIPTION_LIMITS[state.gnr.templateVersion] || GNR_DESCRIPTION_LIMITS.submitter;
}

var GNR_DEFAULT_INTENDED_USE = '130.000'; // Option A免責運用の既定Intended use code

/** テキスト欄の実測フィット処理（2026-08-13 実機テストで発覚した「文字の見切れ」への
 *  対応）。様式の各テキスト欄のDA既定フォントサイズ(12pt)は欄の実寸に対して大きすぎる
 *  場合があり、そのまま書き込むと長い値が欄からはみ出す。GNR_FIT_MAX_FONT_SIZEを上限、
 *  GNR_FIT_MIN_FONT_SIZEを下限として、GNR_FIT_FONT_STEP刻みで欄の幅に収まる最大サイズを
 *  実測（font.widthOfTextAtSize）して探す。下限でも収まらない場合は黙って切り捨てず、
 *  gnrGeneratePdf()でエラーにして生成を止める（既存の「黙って切らない」方針を踏襲）。 */
var GNR_FIT_MAX_FONT_SIZE = 12; // 様式のDA既定値と同じ上限
var GNR_FIT_MIN_FONT_SIZE = 8;  // これ未満は可読性が失われるため下限とする
var GNR_FIT_FONT_STEP = 0.5;
var GNR_FIT_PADDING_X = 4; // 欄の左右内側余白（Acrobat既定の内側マージン相当の安全マージン）

// ---- base64 <-> ArrayBuffer ヘルパー（TSCA機能のtscaArrayBufferToBase64等と同じ処理を
//      gnr接頭辞で独立して持つ。TSCA機能のコードには一切触れないため） ----
function gnrArrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var chunkSize = 0x8000;
  var chunks = [];
  for (var i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

function gnrBase64ToUint8Array(base64) {
  var binary = atob(base64);
  var len = binary.length;
  var bytes = new Uint8Array(len);
  for (var i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function gnrFormatDateMMDDYYYY(d) {
  var mm = d.getMonth() + 1;
  var dd = d.getDate();
  return (mm < 10 ? '0' + mm : String(mm)) + '/' + (dd < 10 ? '0' + dd : String(dd)) + '/' + d.getFullYear();
}

/** ファイル名用の生成日（YYYYMMDD）。追跡番号が未入力の場合のファイル名に使う。 */
function gnrFormatDateYYYYMMDD(d) {
  var mm = d.getMonth() + 1;
  var dd = d.getDate();
  return String(d.getFullYear()) + (mm < 10 ? '0' + mm : String(mm)) + (dd < 10 ? '0' + dd : String(dd));
}

/** サブビュー切り替え（#sectionGnr 内の .gnr-sub 要素のみ対象） */
function showGnrSub(id) {
  document.querySelectorAll('.gnr-sub').forEach(function(el) {
    el.style.display = (el.id === id) ? '' : 'none';
  });
}

/** 会社情報設定の「Name and Title」から氏名部分だけを取り出す（カンマ区切り想定）。
 *  TSCA機能のtscaSplitNameTitle()と同じロジックだが、TSCA機能のコードを一切
 *  変更しない・呼び出さないようgnr接頭辞で独立して持つ。 */
function gnrSplitNameTitle(nameTitle) {
  var s = (nameTitle || '').trim();
  var idx = s.indexOf(',');
  if (idx === -1) return { name: s, title: '' };
  return { name: s.substring(0, idx).trim(), title: s.substring(idx + 1).trim() };
}

/** #tscaProductDesc等と同じ正規化: 連続空白を1つに、改行は1スペースへ潰して1行化する
 *  （DescriptionフィールドはAcroForm上も1行のテキストフィールドのため）。 */
function gnrNormalizeDescription(raw) {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

/** #sectionGnr を開く。gnrEnterForm()で記入フォームへ進む。 */
function openGnrSection() {
  showSection('sectionGnr');
  gnrEnterForm();
}

/** GNR入力フォーム（Part V）のラベルを、確認画面と同じgnrPartVLabels()に従って
 *  書き換える（2026-09-25 独立レビュー指摘対応: 確認画面（gnrProceedToConfirm）は
 *  様式のバージョンに応じてラベルが切り替わるのに、入力フォーム側のラベルは
 *  "35 Submitter company name"〜"40 Date"に固定されたままだった）。
 *  panel.html側で各<label>にgnrCompanyNameLabel等のidを振ってあり、ここではその
 *  textContentを差し替えるだけで、for属性（クリックでの入力欄フォーカス）等の既存の
 *  挙動には触れない。gnrUpdateTemplateStatus()（様式の状態が変わるたび呼ばれる：
 *  フォームを開いた時・差し替え成功時・リセット時）から呼ぶことで、常に「今読み込んで
 *  いる様式」のラベルに追従する。要素が無ければ何もしない（安全側）。 */
function gnrApplyPartVLabels() {
  var labels = gnrPartVLabels();
  var idToLabel = [
    ['gnrCompanyNameLabel', labels.companyName],
    ['gnrSubmitterTitleLabel', labels.title],
    ['gnrSubmitterNameLabel', labels.name],
    ['gnrSubmitterPhoneLabel', labels.phone],
    ['gnrSubmitterEmailLabel', labels.email],
    ['gnrSubmitterDateLabel', labels.date40]
  ];
  idToLabel.forEach(function(pair) {
    var el = document.getElementById(pair[0]);
    if (el) el.textContent = pair[1];
  });
}

/** 様式PDFの状態表示（差し替え済み／同梱）と差し替えリセットボタンの表示を更新する。
 *  2026-09-25追加: 様式のバージョン（'submitter'旧版／'certifier'新版）も実際に
 *  読み込んで判別し、state.gnr.templateVersionにキャッシュする（同梱ファイルの
 *  中身を決め打ちしない。data/cpsc_gnr_template.pdfは2026-09-25にFedEx公式APAC版
 *  ＝'certifier'へ差し替え済みだが、将来さらに差し替えられた場合もコード変更なしで
 *  正しく判別・表示されるようにするため）。バイト列の読み込み・PDF解析は非同期の
 *  ため、判別が終わるまでは「確認中…」の暫定表示のまま残す。
 *  判別開始時点（既知の値、または前回までのキャッシュ）と、実際に判別が完了した時点の
 *  両方でgnrApplyPartVLabels()・gnrUpdateDescCount()を呼び、入力フォームのPart V
 *  ラベル・Description欄の文字数目安を様式のバージョンに追従させる
 *  （独立レビュー指摘対応、2026-09-25）。 */
function gnrUpdateTemplateStatus() {
  chrome.storage.local.get(['_hsGnrTemplatePdf'], function(stored) {
    var hasCustom = !!stored._hsGnrTemplatePdf;
    state.gnr.templateLoaded = hasCustom;
    var statusEl = document.getElementById('gnrTemplateStatusText');
    var resetBtn = document.getElementById('gnrResetTemplateBtn');
    if (resetBtn) resetBtn.style.display = hasCustom ? '' : 'none';
    if (statusEl) {
      statusEl.textContent = hasCustom
        ? '差し替えた様式を使用中です（様式の版を確認中…）'
        : '同梱の様式（FedEx CPSC Goods Not Registered）を使用中です（様式の版を確認中…）';
    }
    // 判別完了前でも、直近までにキャッシュされている値（前回判別済みの値、または
    // 既定のsubmitter）でひとまず表示を合わせておく。
    gnrApplyPartVLabels();
    gnrUpdateDescCount();

    gnrGetTemplateBytes(function(bytes, err) {
      if (!bytes || typeof PDFLib === 'undefined') return; // 判別失敗時は「確認中…」表示のまま残す（黙って誤表示しない）
      PDFLib.PDFDocument.load(bytes).then(function(doc) {
        var version = gnrDetectFormVersion(doc);
        state.gnr.templateVersion = version;
        gnrApplyPartVLabels();
        gnrUpdateDescCount();
        if (!statusEl) return;
        var label = gnrVersionLabel(version);
        statusEl.textContent = hasCustom
          ? ('差し替えた様式（' + label + '）を使用中です。')
          : ('同梱の様式（FedEx CPSC Goods Not Registered・' + label + '）を使用中です。');
      }).catch(function() { /* 判別失敗時は「確認中…」表示のまま残す */ });
    });
  });
}

/** 様式PDFのバイト列を取得する。差し替え済みならchrome.storage.localから、
 *  なければ同梱の data/cpsc_gnr_template.pdf を fetch(chrome.runtime.getURL(...)) で
 *  読み込む（拡張機能内のローカルファイル読み込みであり、外部通信ではない）。
 *  callback(bytes) または失敗時 callback(null, err) を呼ぶ。 */
function gnrGetTemplateBytes(callback) {
  chrome.storage.local.get(['_hsGnrTemplatePdf'], function(stored) {
    if (stored._hsGnrTemplatePdf) {
      callback(gnrBase64ToUint8Array(stored._hsGnrTemplatePdf));
      return;
    }
    fetch(chrome.runtime.getURL('data/cpsc_gnr_template.pdf'))
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then(function(buf) { callback(new Uint8Array(buf)); })
      .catch(function(err) { callback(null, err); });
  });
}

/** 差し替え候補PDFに、この機能が書き込む必須項目がすべて解決できるかを検証する
 *  （2026-09-25対応、同日中に候補名リスト方式へ再改修: gnrResolveFieldMap()で
 *  論理項目ごとに候補名との完全一致を試み、既知のどの変種（'submitter'・
 *  'certifier'の中井さん提供版・公式APAC版のいずれ）でも受け入れられるようにする）。
 *  フォーム自体が読めない、またはどの変種にも一致しない場合は、必須論理項目
 *  すべてを不足扱いにする（黙って受け入れて後から書き込みエラーになるのを防ぐ、
 *  安全側の既定＝フェイルクローズ）。
 *  戻り値: { version: 'submitter'|'certifier'|null, missing: [...] }
 *  （missingは不足している項目の日本語ラベル配列。問題なければ空配列）。 */
function gnrMissingRequiredFields(doc) {
  try {
    var form = doc.getForm();
    var names = form.getFields().map(function(f) { return f.getName(); });
    var result = gnrResolveFieldMap(names);
    if (!result.version) {
      var labels = result.missingRequired.map(function(key) { return GNR_REQUIRED_FIELD_LABELS[key] || key; });
      return { version: null, missing: labels };
    }
    return { version: result.version, missing: [] };
  } catch (e) {
    return { version: null, missing: GNR_REQUIRED_LOGICAL_FIELDS.map(function(key) { return GNR_REQUIRED_FIELD_LABELS[key]; }) };
  }
}

/** ファイル選択時（差し替え）: PDFを読み込み、必須フィールドの存在を検証してから
 *  base64でローカル保存する。必須フィールドが1つでも欠けていれば差し替えを拒否する
 *  （黙って受け入れて後から書き込みエラーになるのを防ぐ）。 */
function gnrHandleFileSelect(file) {
  var msgEl = document.getElementById('gnrUploadMsg');
  if (!file) return;
  if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name || '')) {
    showMessage(msgEl, 'error', 'PDFファイルを選択してください。');
    return;
  }
  showMessage(msgEl, 'info', '読み込み中…');

  var reader = new FileReader();
  reader.onload = function(e) {
    var arrayBuffer = e.target.result;
    var base64 = gnrArrayBufferToBase64(arrayBuffer);

    if (typeof PDFLib === 'undefined') {
      showMessage(msgEl, 'error', 'PDF処理ライブラリの読み込みに失敗しました。拡張機能を再読み込みしてください。');
      return;
    }

    PDFLib.PDFDocument.load(arrayBuffer).then(function(doc) {
      var result = gnrMissingRequiredFields(doc);
      if (result.missing.length) {
        var versionNote = result.version ? '' : '（様式のバージョンも判別できませんでした）';
        showMessage(msgEl, 'error',
          'このPDFには必須のフォーム項目が見つからないため、差し替えを中止しました' + versionNote + '。不足項目: ' + result.missing.join(' / '));
        return;
      }
      chrome.storage.local.set({ _hsGnrTemplatePdf: base64 }, function() {
        state.gnr.templateLoaded = true;
        state.gnr.templateVersion = result.version;
        showMessage(msgEl, 'success', '差し替えた様式PDF（' + gnrVersionLabel(result.version) + '）を読み込みました（必須フォーム項目を確認しました）。');
        gnrUpdateTemplateStatus();
      });
    }).catch(function(err) {
      showMessage(msgEl, 'error', 'PDFの読み込みに失敗しました: ' + (err && err.message ? err.message : String(err)));
    });
  };
  reader.onerror = function() {
    showMessage(msgEl, 'error', 'ファイルの読み込みに失敗しました。');
  };
  reader.readAsArrayBuffer(file);
}

/** 差し替えた様式PDFを削除し、同梱の様式に戻す */
function gnrResetTemplate() {
  chrome.storage.local.remove(['_hsGnrTemplatePdf'], function() {
    state.gnr.templateLoaded = false;
    state.gnr.templateVersion = null; // gnrUpdateTemplateStatus()が直後に再判別してキャッシュし直す
    var fileInput = document.getElementById('gnrFileInput');
    if (fileInput) fileInput.value = '';
    var msgEl = document.getElementById('gnrUploadMsg');
    if (msgEl) msgEl.style.display = 'none';
    gnrUpdateTemplateStatus();
  });
}

/** Description欄の文字数カウンタを更新する（正規化後の1行の長さで判定・表示する）。
 *  gnrDescriptionLimits().guideMaxは様式の欄の実寸から実測した「目安」であり
 *  （2026-09-25: 様式バージョンにより値が異なるためgnrDescriptionLimits()経由に変更）、
 *  超過時は赤字強調するが、この時点では入力をブロックしない（黙って切り捨てない）。
 *  実際に欄へ収まるかどうかの最終判定・生成ブロックは、実際に読み込んだ様式PDFの
 *  欄の実寸を使って gnrGeneratePdf() が行う（差し替え様式にも正しく対応するため）。
 *  2026-09-25追記（独立レビュー指摘対応）: 案内文中の「目安は約N文字」のNも、
 *  panel.html側に振ったid（gnrDescGuideMax）経由でgnrDescriptionLimits().guideMaxの
 *  実際の値に書き換える（従来は70固定のHTML文言のままで、様式が新版'certifier'の
 *  場合に実際の目安値35と食い違っていた）。 */
function gnrUpdateDescCount() {
  var el = document.getElementById('gnrDescription');
  var countEl = document.getElementById('gnrDescCount');
  var guideMaxEl = document.getElementById('gnrDescGuideMax');
  var guideMax = gnrDescriptionLimits().guideMax;
  if (guideMaxEl) guideMaxEl.textContent = String(guideMax);
  if (!el || !countEl) return;
  var len = gnrNormalizeDescription(el.value).length;
  countEl.textContent = String(len);
  countEl.className = (len > guideMax) ? 'gnr-count-warn' : '';
}

/** AI入力補助バッジの表示切り替え */
function showGnrAiResultBadge(show) {
  var el = document.getElementById('gnrAiResultBadge');
  if (el) el.style.display = show ? '' : 'none';
}

/** 記入フォーム表示。既定値・会社情報設定からのプリフィルを行う。
 *  Description・Tracking numberの両方が空の場合のみ「新規ドキュメント」とみなし、
 *  Date/Intended use code/Part V欄を初期値で入れ直す（TSCA機能のisFreshStart判定と
 *  同じ考え方）。それ以外（編集途中で確認画面から戻ってきた等）は入力済みの値を
 *  黙って上書きしない。 */
function gnrEnterForm() {
  gnrUpdateTemplateStatus();

  // フォームに入った時点で「PDF完了」フラグを解除する（TSCA機能と同じ考え方）。
  state.gnr.completed = false;

  var descEl = document.getElementById('gnrDescription');
  var trackingEl = document.getElementById('gnrTracking');
  var isFreshStart = !descEl.value.trim() && !trackingEl.value.trim();

  if (isFreshStart) {
    var today = gnrFormatDateMMDDYYYY(new Date());
    document.getElementById('gnrDate').value = today;
    document.getElementById('gnrTracking').value = '';
    document.getElementById('gnrIntendedUse').value = GNR_DEFAULT_INTENDED_USE;
    document.getElementById('gnrDescription').value = '';

    // Part Vのプリフィルは state.company（_hsCompany、設定画面で保存済み）から行う。
    // TSCA機能のtscaEnterForm()と同じプリフィル元・同じ規則（Certifier系が未保存なら
    // Name and Titleのカンマ区切りから氏名・肩書きを補う）を踏襲する。
    var nt = gnrSplitNameTitle(state.company.nameTitle);
    document.getElementById('gnrCompanyName').value    = state.company.name || '';
    document.getElementById('gnrSubmitterName').value  = state.company.certifierName || nt.name || '';
    document.getElementById('gnrSubmitterTitle').value = state.company.certifierTitle || nt.title || '';
    document.getElementById('gnrSubmitterPhone').value = state.company.phone || '';
    document.getElementById('gnrSubmitterEmail').value = state.company.email || '';
    document.getElementById('gnrSubmitterDate').value  = today;
  }

  gnrUpdateDescCount();
  showGnrAiResultBadge(false);
  var aiMsg = document.getElementById('gnrAiMsg');
  if (aiMsg) aiMsg.style.display = 'none';

  showGnrSub('gnrSubForm');
}

// -------------------------------------------------------
// CPSC書類（GNR）: AIでDescriptionを生成
// -------------------------------------------------------

/** AI生成の共通システムプロンプト（Descriptionフィールド専用・1行）。
 *  TSCA機能のtscaAiSystemPrompt()を「共通基準」として、状態(Used/New)判定・年齢固定値・
 *  Collectible形式・他セラー年齢表記コピー禁止の各ルールをGNR用に合わせて移植した
 *  （2026-08-13 対応。TSCA機能自体（tscaAiSystemPrompt）は変更していない）。
 *  文字数の厳格な上限（GNR_DESCRIPTION_STRICT_MAX＝60字。※submitter版のみ。
 *  certifier版は30字。下記【2026-09-25追記】参照）をプロンプトに明記する
 *  （2026-08-13再対応: 一度は「文字数上限は書かない」方針にしたが、実機でCollectible形式＋
 *  年齢表記により115字のDescriptionが生成され、gnrGeneratePdf()の欄幅実測ブロックに
 *  毎回引っかかってPDF生成まで到達できない不具合が発生したため）。
 *  GNR_DESCRIPTION_STRICT_MAX(60、※submitter版のみ)は、同梱テンプレートのDescription欄(247.9x15.0pt)を
 *  8pt（gnrGeneratePdfのフォント下限）でpdf-libのwidthOfTextAtSizeで実測した結果に基づく
 *  安全側の値: 「Collectible <type> "<ALL-CAPS 1語の商品名>", Not for Children (Age 15+)」
 *  のような大文字が多い意地悪な文字列では63文字時点で欄をわずかに超え始めることを確認した
 *  （典型的な英語表記なら65〜68文字でもぎりぎり収まるが、余裕がほぼ無い）。60文字なら
 *  この意地悪ケースでも実測22pt以上の余裕がある。それでも欄への最終的な収まりは
 *  gnrGeneratePdf()の実測フィット処理（8ptまで縮小・それでも収まらなければ生成ブロック）が
 *  最終安全網として判定する（このプロンプトの60字はAIへの目標値であり、保証ではない）。
 *  年齢表記の機械ガードは既存のtscaFindInvalidAgeLabels()をそのまま流用する
 *  （gnrGenerateDescription/gnrRunAiFromPageFlow/gnrGoToConfirm参照）。
 *  60字超過時の自動短縮リトライはgnrFinalizeAiDescription()が行う
 *  （TSCA機能のtscaFinalizeAiTitle()と同じ「1回だけAIに短縮を再依頼する」パターン）。
 *  【2026-09-25追記】上記はいずれも様式'submitter'（旧版）の60字の話。本関数は実際には
 *  gnrDescriptionLimits().strictMaxを参照するため、'certifier'（新版）読み込み中は
 *  30字（GNR_DESCRIPTION_STRICT_MAX_CERTIFIER）がプロンプトに明記される。 */
function gnrAiSystemPrompt() {
  // Description欄の文字数上限は様式のバージョン（'submitter'旧版/'certifier'新版）
  // により異なる（2026-09-25対応、gnrDescriptionLimits参照）。
  var strictMax = gnrDescriptionLimits().strictMax;
  return [
    'You are helping prepare a US CPSC (Consumer Product Safety Commission) "Certificate of Compliance —',
    'Goods Not Regulated" declaration for a shipment of used/secondhand consumer goods exported from Japan',
    'to the US, filed under Option A (the product is not regulated by CPSC).',
    'Given the product information below (it may be in Japanese), write ONE single-line factual English',
    'product description for the "Description" field of the form.',
    'Rules:',
    '- ONE line only (no line breaks). NEVER exceed ' + strictMax + ' characters in total,',
    '  including spaces and punctuation. This is an ABSOLUTE requirement, not a target.',
    '- Factual only. No exaggeration, no marketing or promotional language.',
    '- Start with the condition word "Used" or "New":',
    '  * Use "Used" if the source indicates a secondhand item (中古, used, pre-owned, 目立った傷や汚れなし, etc.).',
    '  * Use "New" ONLY if the source clearly states the item is new/unused/unopened (新品, 未使用, 未開封, etc.).',
    '  * If the condition cannot be determined, use "Used" (items handled by this tool come from Japanese',
    '    secondhand marketplaces).',
    '- For toys and collectibles (see the age statement rules below), use this exact format',
    '  (no quotes around the product name, no comma before the age statement):',
    '  <Condition> <Brand> <short product name> <item type> For Ages NN+',
    '- For all other products (kitchenware, clothing, electronics, etc.), use this format with NO',
    '  age statement:',
    '  <Condition> <Brand> <short product name> <item type>',
    '- The angle brackets above are placeholder labels only, never print literal brackets. <Brand> is',
    '  optional: when the brand is unknown or the item is unbranded, OMIT that word entirely — never',
    '  write "Unbranded", "No Brand", "Generic", or empty brackets [] in its place.',
    '- Age statement rules (FIXED values, appended at the END, only for toys/collectibles):',
    '  * Trading cards and card games: append " For Ages 13+". Always exactly 13+.',
    '  * ALL other toys and collectibles - anime/manga figures, character goods, plush toys, model kits,',
    '    dolls, AND toys meant for actual play: append " For Ages 15+". These are exported',
    '    as collector items for adults, so Age 15+ is ALWAYS used, even for products originally marketed',
    '    to young children.',
    '  * IGNORE any age label that appears in the source information (e.g. "4+", "Ages 3 and up",',
    '    "対象年齢6歳以上"). Such labels come from the manufacturer or other sellers and MUST NOT be',
    '    copied. Use ONLY the fixed values above: For Ages 13+ for trading cards and card games,',
    '    For Ages 15+ for every other toy or collectible.',
    '  * Omit the age statement when the product is not a toy or collectible.',
    '- Do NOT include model numbers, materials, or percentages. Keep it short and factual.',
    '- The condition word ("Used"/"New") and the age statement suffix (when the product is a toy or',
    '  collectible) are MANDATORY and must NEVER be dropped to save space.',
    '- Character budget (how to ALWAYS stay within ' + strictMax + ' characters), in this priority order:',
    '  (a) First, omit the brand name if the total would otherwise exceed the limit.',
    '  (b) Next, shorten the product name to just the core character/card/product name (drop',
    '      series names and subtitles, e.g. "Ultimate Madoka & Devil Homura" -> "Madoka & Homura").',
    '  (c) Finally, use the shortest generic noun for the item type (Figure / Plush / Card / Model Kit).',
    'Examples:',
    '  Used Goku Figure For Ages 15+',
    '  Used Pikachu Card For Ages 13+',
    '  Used plastic kitchen storage container XYZ',
    '  New Sakura Blossom Ceramic Coffee Mug',
    'Return ONLY a JSON object with exactly the key "description". No markdown, no code fences, no explanation.',
    'Example output: {"description": "Used Goku Figure For Ages 15+"}'
  ].join('\n');
}

/** AI応答テキストから {description} を取り出す。コードフェンス・前後の説明文が
 *  混ざっていても、最初の '{' から最後の '}' までをJSONとして解析する。
 *  解析できない・descriptionが無い場合は Error を投げる。 */
function gnrParseAiJson(content) {
  var s = (content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  var start = s.indexOf('{');
  var end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('AIの応答がJSON形式ではありませんでした');
  var obj;
  try {
    obj = JSON.parse(s.slice(start, end + 1));
  } catch (e) {
    throw new Error('AIの応答（JSON）を解析できませんでした');
  }
  var description = (typeof obj.description === 'string') ? gnrNormalizeDescription(obj.description) : '';
  if (!description) throw new Error('AIの応答にdescriptionが含まれていませんでした');
  return { description: description };
}

/** OpenAI Chat Completions を呼び、応答を gnrParseAiJson で {description} に変換して
 *  cb(null, result) で返す。失敗（HTTP/空応答/不正JSON）は cb(err, null)。
 *  エンドポイント・モデル・認証は既存のTSCA/FedEx機能と同じOpenAI利用パターンを踏襲する。 */
function gnrCallAiJson(systemPrompt, userContent, cb) {
  fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.openaiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      max_completion_tokens: 200
    })
  })
  .then(function(r) {
    if (!r.ok) {
      return r.json().then(function(errBody) {
        throw new Error((errBody.error && errBody.error.message) || ('HTTP ' + r.status));
      });
    }
    return r.json();
  })
  .then(function(data) {
    var content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('AIからの応答が空でした');
    cb(null, gnrParseAiJson(content));
  })
  .catch(function(e) {
    cb(e, null);
  });
}

/** Descriptionの年齢表記を機械検査する（2026-08-13 対応。TSCAの共通基準をGNRへ適用）。
 *  TSCA機能のtscaFindInvalidAgeLabels()をそのまま流用する（GNR独自の正規表現は
 *  持たない＝TSCA側の判定基準・実装と完全に同じになることを保証し、tscaFindInvalidAgeLabels
 *  自体は変更しない）。不正な年齢表記があればエラーメッセージ文字列を返す。問題なければnull。 */
function gnrFindAgeLabelError(description) {
  var bad = tscaFindInvalidAgeLabels(description);
  if (!bad.length) return null;
  return TSCA_AGE_LABEL_ERROR + '（検出: ' + bad.join(', ') + '）';
}

/** 超過Descriptionの短縮をAIに1回だけ再依頼するときのシステムプロンプト
 *  （2026-08-13追加。TSCA機能のtscaShortenTitlePrompt()と同じ「1回だけ短縮を再依頼する」
 *  パターンを踏襲）。状態語(Used/New)と年齢表記サフィックス（該当商品のみ）は維持させ、
 *  (a)", by <brand>"省略 (b)商品名短縮 (c)item type簡潔化 の優先順位で短縮させる。 */
function gnrShortenDescriptionPrompt() {
  // Description欄の文字数上限は様式のバージョンにより異なる（2026-09-25対応、
  // gnrDescriptionLimits参照）。
  var strictMax = gnrDescriptionLimits().strictMax;
  return [
    'The product description below is too long to fit on one line of a US customs form.',
    'Rewrite it so the WHOLE description is ' + strictMax + ' characters or fewer.',
    'This is an ABSOLUTE requirement.',
    'Shorten in this priority order:',
    '  (a) First, omit the brand name if present.',
    '  (b) Next, shorten the product name to just the core character/card/product name',
    '      (drop series names and subtitles).',
    '  (c) Finally, use a shorter, more generic item type noun.',
    'NEVER remove the leading condition word ("Used"/"New") or the age statement suffix',
    '(" For Ages 13+" or " For Ages 15+") if it is present in the original —',
    'keep those EXACTLY as they are. Keep the same overall meaning; do not add anything new.',
    'Return ONLY a JSON object: {"description": "<shortened description>"}. No markdown, no explanation.'
  ].join('\n');
}

/** AI生成直後のDescription仕上げ処理（2026-08-13追加。TSCA機能のtscaFinalizeAiTitle()と
 *  同じ「実測（この場合は文字数）で長すぎたら1回だけAIに短縮を再依頼する」パターンを
 *  GNRへ移植した。実機で、Collectible形式＋年齢表記の導入によりAI生成Descriptionが
 *  115字になり、gnrGeneratePdf()の欄幅実測ブロックに毎回引っかかってPDF生成まで
 *  到達できない不具合が発生したための対応）。
 *  1) GNR_DESCRIPTION_STRICT_MAX（60字。※submitter版のみ。certifier版は30字。実際には
 *     下記のとおりgnrDescriptionLimits().strictMaxを参照する）を超えていたら、AIに
 *     1回だけ短縮を再依頼する。
 *  2) 短縮後も同じ上限を超える場合は、現行どおりエラー表示のみ（Descriptionには結果を
 *     そのまま入れたままにし、黙って切り捨てない。手動修正できる）。
 *  3) 年齢表記の機械ガード（gnrFindAgeLabelError、TSCA共通基準）は短縮後の最終文字列に
 *     対して適用する。
 *  done(finalDescription, errText) を必ず1回呼ぶ。errTextはnull（問題なし）または
 *  ユーザー向けエラーメッセージ（長さ超過・年齢表記違反の両方があれば改行で併記）。
 *  msgElは短縮リトライ中の進行表示に使う（gnrGenerateDescription/gnrRunAiFromPageFlowの
 *  どちらの呼び出し元でも、その画面で現在表示されているメッセージ要素を渡す）。 */
function gnrFinalizeAiDescription(description, msgEl, done) {
  // ブランド不明時のプレースホルダー語・空角括弧を機械的に除去（2026-08-14対応）
  description = sanitizeBrandPlaceholder(description);
  // Description欄の文字数上限は様式のバージョンにより異なる（2026-09-25対応、
  // gnrDescriptionLimits参照）。以降のtooLong判定はこの値を使う。
  var strictMax = gnrDescriptionLimits().strictMax;

  function finish(desc, tooLong) {
    var errs = [];
    if (tooLong) {
      errs.push('Descriptionが' + strictMax + '文字を超えています（現在' + desc.length + '文字）。手動で短くしてください。');
    }
    var ageErr = gnrFindAgeLabelError(desc);
    if (ageErr) errs.push(ageErr);
    done(desc, errs.length ? errs.join('\n') : null);
  }

  if (description.length <= strictMax) {
    finish(description, false);
    return;
  }

  // 自動短縮リトライ（1回だけ）
  showMessage(msgEl, 'info', 'Descriptionが長いため短縮中…');
  // 決定的ガード（2026-08-13追加、標準形式統一に伴い2026-08-13正規表現更新）: 短縮前の
  // 文字列に年齢表記サフィックスが含まれていたかどうかを、AI呼び出し前に機械的に記録して
  // おく。gnrFindAgeLabelError（tscaFindInvalidAgeLabelsの流用）は「誤った年齢の存在」しか
  // 検出できず、短縮リトライでAIがサフィックスを丸ごと削ってしまうケース（消失）は検出
  // できないため、ここで別途チェックする。
  var gnrAgeSuffixRe = /For Ages 1[35]\+/;
  var hadAgeSuffix = gnrAgeSuffixRe.test(description);
  gnrCallAiJson(gnrShortenDescriptionPrompt(), description, function(err, retry) {
    if (err || !retry || !retry.description) {
      // リトライ失敗: 元のdescriptionのまま超過エラーとして返す
      finish(description, true);
      return;
    }
    if (hadAgeSuffix && !gnrAgeSuffixRe.test(retry.description)) {
      // 短縮リトライで年齢表記サフィックスが消失した: 短縮結果を採用せず、
      // 元の文字列のまま超過エラーとして返す（手動修正を促す既存のエラー経路）。
      finish(description, true);
      return;
    }
    retry.description = sanitizeBrandPlaceholder(retry.description);
    finish(retry.description, retry.description.length > strictMax);
  });
}

/** 「✨ AIで英語説明を生成」ボタン: Description欄に入力済みの内容（日本語可）を
 *  元情報として、AIで1行の英語Descriptionを生成して同じ欄にセットする。
 *  TSCA機能のtscaGenerateDescription()と同じ「入力欄の内容を元情報として使い、
 *  結果を同じ欄に上書きする」パターンを踏襲する。
 *  長さ超過時の自動短縮リトライ・年齢表記ガードはgnrFinalizeAiDescription()で行う。 */
function gnrGenerateDescription() {
  var msgEl = document.getElementById('gnrAiMsg');
  var btn = document.getElementById('gnrAiDescBtn');
  var textEl = document.getElementById('gnrDescription');

  if (!state.openaiKey) {
    showMessage(msgEl, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    return;
  }
  var source = textEl.value.trim();
  if (!source) {
    showMessage(msgEl, 'error', '商品名など、元になる情報を先に入力してください（日本語可）。');
    return;
  }

  btn.disabled = true;
  showMessage(msgEl, 'info', '生成中…');

  gnrCallAiJson(gnrAiSystemPrompt(), source, function(err, result) {
    if (err || !result) {
      btn.disabled = false;
      showMessage(msgEl, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー'));
      return;
    }
    // 長さ超過時は1回だけ自動短縮リトライ→年齢表記ガード（TSCA共通基準）。
    // リトライ中もボタンは無効のまま・進行表示はmsgElに出る。
    gnrFinalizeAiDescription(result.description, msgEl, function(finalDescription, errText) {
      btn.disabled = false;
      textEl.value = finalDescription;
      gnrUpdateDescCount();
      showGnrAiResultBadge(true);
      if (errText) {
        showMessage(msgEl, 'error', errText);
        return;
      }
      // gnrFinalizeAiDescriptionがerrText無しで返す時点で
      // finalDescription.length <= gnrDescriptionLimits().strictMax < gnrDescriptionLimits().guideMax
      // （様式バージョンに対応する上限。submitter=60/70・certifier=30/35のいずれか）
      // が保証されるため、目安超過の警告は不要（常に目安以内で収まっている）。
      msgEl.style.display = 'none';
    });
  });
}

// -------------------------------------------------------
// CPSC書類（GNR）: 確認画面・PDF生成
// -------------------------------------------------------

/** 記入フォームの内容を検証し、確認画面へ進む。
 *  Description必須、会社名必須（GNR_REQUIRED_LOGICAL_FIELDSのうちユーザーが直接入力する
 *  項目。表示ラベルは様式のバージョンによりgnrPartVLabels()経由で切り替える）、
 *  および年齢表記の機械ガード（TSCA共通基準。2026-08-13追加）をここでチェックする。
 *  黙って切り捨てたり書き換えたりはせず、問題があればアラートで知らせて止める。
 *  Descriptionの文字数上限チェックはここでは行わない（2026-08-13
 *  実機テストで発覚した不具合対応）。様式の欄に収まるかどうかは実際に読み込んだ
 *  様式PDFの欄の実寸とフォントサイズの実測でしか正確に判定できないため、
 *  実測フィット処理とあわせてgnrGeneratePdf()で最終判定・生成ブロックを行う
 *  （差し替え様式でも欄の実寸を正しく使って判定するため）。 */
function gnrGoToConfirm() {
  var tracking        = document.getElementById('gnrTracking').value.trim();
  var date            = document.getElementById('gnrDate').value.trim();
  var intendedUse     = document.getElementById('gnrIntendedUse').value.trim() || GNR_DEFAULT_INTENDED_USE;
  var description     = gnrNormalizeDescription(document.getElementById('gnrDescription').value);
  var companyName     = document.getElementById('gnrCompanyName').value.trim();
  var submitterTitle  = document.getElementById('gnrSubmitterTitle').value.trim();
  var submitterName   = document.getElementById('gnrSubmitterName').value.trim();
  var submitterPhone  = document.getElementById('gnrSubmitterPhone').value.trim();
  var submitterEmail  = document.getElementById('gnrSubmitterEmail').value.trim();
  var submitterDate   = document.getElementById('gnrSubmitterDate').value.trim();

  if (!description) {
    alert('Description（商品説明）を入力してください。');
    return;
  }
  var ageErr = gnrFindAgeLabelError(description);
  if (ageErr) {
    alert(ageErr);
    return;
  }
  if (!companyName) {
    alert(gnrPartVLabels().companyName + ' を入力してください。');
    return;
  }

  document.getElementById('gnrIntendedUse').value = intendedUse;

  var f = {
    tracking: tracking,
    date: date,
    intendedUse: intendedUse,
    description: description,
    companyName: companyName,
    submitterTitle: submitterTitle,
    submitterName: submitterName,
    submitterPhone: submitterPhone,
    submitterEmail: submitterEmail,
    submitterDate: submitterDate
  };

  gnrProceedToConfirm(f);
}

/** 検証通過後、確認画面を構築して表示する。Part V（会社情報欄）のラベルは
 *  gnrPartVLabels()経由で様式のバージョン（state.gnr.templateVersion）に応じて
 *  切り替える（2026-09-25対応）。 */
function gnrProceedToConfirm(f) {
  state.gnr.form = f;

  var labels = gnrPartVLabels();
  var rows = [
    ['Tracking number', f.tracking || '（未入力・後で手書き）'],
    ['Date', f.date || '(未入力)'],
    ['Intended use code', f.intendedUse],
    ['Description', f.description],
    ['Option A', 'product is not regulated by this agency（チェックします）'],
    [labels.companyName, f.companyName],
    [labels.title, f.submitterTitle || '(未入力・任意)'],
    [labels.name, f.submitterName || '(未入力・任意)'],
    [labels.phone, f.submitterPhone || '(未入力・任意)'],
    [labels.email, f.submitterEmail || '(未入力・任意)'],
    [labels.date40, f.submitterDate || '(未入力・任意)']
  ];

  var table = document.getElementById('gnrConfirmTable');
  table.innerHTML = '';
  rows.forEach(function(r) {
    var tr = document.createElement('tr');
    var tdL = document.createElement('td');
    tdL.className = 'tsca-confirm-label';
    tdL.textContent = r[0];
    var tdV = document.createElement('td');
    tdV.className = 'tsca-confirm-value';
    tdV.textContent = r[1];
    tr.appendChild(tdL);
    tr.appendChild(tdV);
    table.appendChild(tr);
  });

  var checkEl = document.getElementById('gnrChildCheck');
  checkEl.checked = false;
  document.getElementById('gnrGenerateBtn').disabled = true;

  showGnrSub('gnrSubConfirm');
}

// -------------------------------------------------------
// CPSC書類（GNR）: テキスト欄の実測フィット処理
// -------------------------------------------------------

/** テキストフィールドの実際の欄のRect（x, y, width, height / pt、左下原点）を取得する。
 *  GNR様式は1フィールド=1ウィジェット前提。取得できない場合はnull。
 *  2026-08-14: 旧gnrGetFieldWidth()を、値の紙面焼き付け方式への変更に伴い改名・拡張した
 *  （幅だけでなく描画位置x/yと高さも必要になったため）。呼び出し元・用途は不変。 */
function gnrGetFieldRect(field) {
  var widgets = field.acroField.getWidgets();
  if (!widgets || !widgets.length) return null;
  return widgets[0].getRectangle();
}

/** text が maxWidth に収まる最大フォントサイズ（GNR_FIT_MAX_FONT_SIZE以下・
 *  GNR_FIT_MIN_FONT_SIZE以上、GNR_FIT_FONT_STEP刻み）を返す。収まらなければnull。
 *  空文字は描画されないため常にGNR_FIT_MAX_FONT_SIZEを返す。 */
function gnrFitFontSize(font, text, maxWidth) {
  if (!text) return GNR_FIT_MAX_FONT_SIZE;
  for (var size = GNR_FIT_MAX_FONT_SIZE; size >= GNR_FIT_MIN_FONT_SIZE; size -= GNR_FIT_FONT_STEP) {
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return size;
  }
  return null;
}

/** GNR_FIT_MIN_FONT_SIZEでも欄に収まらない場合の「あと何文字削る必要があるか」の目安を
 *  返す。文字幅は文字種によって異なり均一ではないため厳密な文字数ではなく、
 *  下限サイズでの平均文字幅から概算した目安値（端数切り上げ・最低1）。 */
function gnrEstimateCharsOver(font, text, maxWidth) {
  var widthAtMin = font.widthOfTextAtSize(text, GNR_FIT_MIN_FONT_SIZE);
  var avgCharWidth = widthAtMin / text.length;
  var overWidth = widthAtMin - maxWidth;
  return Math.max(1, Math.ceil(overWidth / avgCharWidth));
}

/** テキスト欄のRect内で、フォントサイズに応じた描画y座標（ベースライン、pt）を返す
 *  （2026-08-14追加）。TSCA機能のように様式ごとに手実測した固定座標を持つ代わりに、
 *  差し替え様式でも欄のRectから機械的に算出できるようにする簡易式: 欄の高さから
 *  フォントサイズを引いた残りの半分を下端からの余白とし、さらにディセンダ分の目安として
 *  フォントサイズの15%を足す（Helveticaのディセンダに対する経験的な補正値。実機PNG
 *  レンダリングで欄からのはみ出し・極端な偏りがないことを目視確認済み）。 */
function gnrTextBaselineY(rect, fontSize) {
  return rect.y + Math.max((rect.height - fontSize) / 2, 0) + fontSize * 0.15;
}

/** チェックボックスのRect内にチェックマーク（✓）のポリラインを描画する（2026-08-14追加。
 *  修正2: 従来のテンプレート由来の塗りつぶし表示をやめ、TSCA機能と同じチェックマークの
 *  見た目に統一）。TSCA機能のTSCA_CHECK_OFFSETS（実際に手描きでチェックされたPDFの
 *  ベクター線を実測して得た形状）と同じ考え方だが、TSCA_CHECK_OFFSETSは固定18x18ptの
 *  チェックボックス専用の絶対値（pt）であり、そのままでは差し替え可能なGNR様式の
 *  チェックボックス（同梱様式では約12.12x10.92pt、TSCAとは寸法が異なる）に流用できない。
 *  そこでTSCA_CHECK_OFFSETSの各点をボックス幅・高さに対する比率に変換した値
 *  （GNR_CHECK_OFFSET_RATIOS、TSCA_CHECK_OFFSETSの値÷TSCA実測ボックスサイズ18ptから
 *  算出）として独立して持ち、実際のRectのwidth/heightにスケールして描画する
 *  （TSCA機能のコード・定数自体は一切変更しない）。 */
var GNR_CHECK_OFFSET_RATIOS = [
  { dx: 0.1973, dy: 0.5541 },
  { dx: 0.4196, dy: 0.2486 },
  { dx: 0.8362, dy: 0.8597 }
];
var GNR_CHECK_LINE_THICKNESS = 1.2; // pt。GNR様式のチェックボックスは約12x11ptとTSCAの18x18ptより
                                     // 小さいため、TSCA_CHECK_OFFSETSの線幅1.6ptをボックスサイズ比で
                                     // 縮小した値（実機PNGレンダリングで視認性を確認済み）。
function gnrDrawCheckMark(page, rect, color) {
  var pts = GNR_CHECK_OFFSET_RATIOS.map(function(o) {
    return { x: rect.x + o.dx * rect.width, y: rect.y + o.dy * rect.height };
  });
  page.drawLine({ start: pts[0], end: pts[1], thickness: GNR_CHECK_LINE_THICKNESS, color: color });
  page.drawLine({ start: pts[1], end: pts[2], thickness: GNR_CHECK_LINE_THICKNESS, color: color });
}

/** ページのAnnotsから、Subtype=WidgetのアノテーションをすべてOn/Off問わず除去する
 *  （2026-08-14追加）。TSCA機能のtscaGeneratePdf()内の同等処理（インラインIIFE）と
 *  同じロジックをGNR用に独立して持つ（TSCA機能のコード自体は変更しない）。GNR様式は
 *  AcroForm/Fields側とページのAnnots側でフィールドオブジェクトが分裂した欠陥構造
 *  （既知、下記gnrGeneratePdf()コメント参照）を持つが、この処理はページのAnnotsだけを
 *  見て一律にWidgetを除去するため、分裂の有無に関わらずページ側に実際に載っている
 *  ウィジェット注釈は確実に除去される。 */
function gnrRemoveWidgetAnnots(pageNode, context) {
  var annotsName = PDFLib.PDFName.of('Annots');
  var annots = pageNode.lookup(annotsName);
  if (!annots || typeof annots.size !== 'function') return;
  var kept = context.obj([]);
  for (var ai = 0; ai < annots.size(); ai++) {
    var annotDict = annots.lookup(ai);
    var subtype = annotDict && annotDict.get ? annotDict.get(PDFLib.PDFName.of('Subtype')) : null;
    if (subtype === PDFLib.PDFName.of('Widget')) continue;
    kept.push(annots.get(ai));
  }
  pageNode.set(annotsName, kept);
}

/** PDF生成本体（2026-08-14: 値を紙面へ直接焼き付ける方式に変更。修正1）。
 *
 *  背景（配布先ユーザーからの不具合報告）: 従来はAcroFormのテキストフィールド／
 *  チェックボックスに値を書き込む方式（pdf-libのフォームAPI）だった。この方式は、
 *  ウィジェット注釈を描画しない閲覧環境（一部スマホビューア・メール添付プレビュー等）
 *  では記入した値が一切見えず白紙のPDFに見えてしまう。さらに当時同梱していた様式PDF
 *  （旧版。2026-09-25現在はdata/cpsc_gnr_template_v1_submitter.pdfとしてアーカイブ、
 *  同梱ファイル自体は同日にFedEx公式APAC版へ差し替え済み）はAcroForm/Fields側と
 *  ページのAnnots側でフィールドオブジェクトが分裂した欠陥構造を持つ
 *  （2026-08-13実機テストで発覚。pypdfで両
 *  オブジェクトの間接参照番号が異なることを実測確認済み）ため、高レベルAPIで
 *  書き込んだ値がページのAnnots側（一部ビューアが実際の描画に使う側）に反映されず、
 *  不具合の一因にもなっていた（旧gnrForceCheckboxAppearanceState/
 *  gnrSyncTextFieldToPageAnnotsはこの分裂への対策として2026-08-13に追加したが対症療法
 *  であり、フィールド注釈の描画に依存する方式である限り環境非依存にはならないため、
 *  2026-08-14に方式そのものを変更し、この2関数は不要になったため削除した）。
 *
 *  対策方針（TSCA機能のtscaGeneratePdf()と同じ実績パターンをそのまま踏襲）:
 *  AcroFormのフォームAPIは一切使わず、新規PDFドキュメントへ様式ページだけをコピーし、
 *  各欄のRect座標（テンプレートのAcroFormから読み取った値）へpage.drawTextで値を
 *  直接ページ内容として焼き付け、Option Aチェックボックスはチェックマークの
 *  ポリラインを直接描画したうえで、ページのAnnotsからWidget注釈をすべて除去する。
 *  出力に元のroot /AcroFormは一切含まれないため、インタラクティブなフォーム
 *  フィールドが構造的に残らない。
 *  案A（form.flatten()）は、上記の分裂構造によりflatten後もページ側の孤児Widget
 *  注釈が残って焼き付け内容を白背景で覆う恐れがある（TSCA機能で実際に踏んだ罠と
 *  同じ構造）ため採用しない。
 *
 *  記入するのはOption A運用に必要な項目のみ（Tracking number / date / Option A
 *  チェック / Intended use code / Description / Part V Submitter情報）という
 *  従来からの記入範囲は不変。Part II〜IVおよび署名欄（Text1）、Option B、
 *  'undefined'（Noncommercial）は一切触らない（そもそも値を持たないため描画されない・
 *  元のウィジェット注釈も上記の一律除去で消えるため、未記入欄の見た目は様式印字の
 *  枠線・チェックボックス枠のみが残る）。 */
function gnrGeneratePdf() {
  // 子ども向け安全ゲートの再検証（独立レビュー指摘への対応。無変更）。
  // gnrChildCheckのdisabled制御（change時にgnrGenerateBtnのdisabledを切り替える処理）は
  // UI操作を通じてのみ働くため、DevToolsでdisabled属性を外す・この関数を直接呼び出す等で
  // バイパスされうる。PDF生成処理（テンプレート読み込み・描画）に入る前に
  // 必ずチェック状態を再検証し、未チェック・要素が取得できない場合のいずれも
  // 安全側（生成を中断）に倒す。既存のGNR機能内のブロッキングエラー表示（alert）と
  // 同じ方式で知らせる。
  var childCheckEl = document.getElementById('gnrChildCheck');
  if (!childCheckEl || !childCheckEl.checked) {
    alert('「この商品は12歳以下の子ども向けではありません」のチェックが確認できません。確認画面でチェックを入れてから生成してください。');
    return;
  }

  var btn = document.getElementById('gnrGenerateBtn');
  var f = state.gnr.form;
  if (!f) { alert('入力内容が見つかりません。フォームからやり直してください。'); return; }
  if (typeof PDFLib === 'undefined') {
    alert('PDF処理ライブラリの読み込みに失敗しました。拡張機能を再読み込みしてください。');
    return;
  }

  btn.disabled = true;
  btn.textContent = '生成中…';

  gnrGetTemplateBytes(function(templateBytes, err) {
    if (!templateBytes) {
      alert('様式PDFの読み込みに失敗しました: ' + (err && err.message ? err.message : String(err || '')));
      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
      return;
    }

    PDFLib.PDFDocument.load(templateBytes).then(function(templateDoc) {
      // 様式のバージョン（'submitter'旧版／'certifier'新版）を実際に読み込んだ
      // テンプレートから判別する（2026-09-25対応）。差し替え時点（gnrHandleFileSelect）
      // で必須フィールドの存在は確認済みだが、生成時点で改めて実測することで、
      // 差し替え・リセットのタイミングのズレがあっても常に「今読み込んだ様式」に
      // 正しく対応する。判別できない場合は書き込み先フィールド名を決められないため、
      // ここで生成を中断する（黙って旧版のフィールド名で試みてthrowさせない）。
      // 2026-09-25再改修: バージョンの判定だけでなく、実際に書き込むべき具体的な
      // フィールド名（候補名リストとの完全一致で解決した結果）も同時に得る
      // （gnrDetectFormVersion()だけでは'certifier'内の変種＝中井さん提供版／
      // 公式APAC版のどちらの実フィールド名を使うかまでは決まらないため）。
      var resolved = gnrResolveFieldMapFromDoc(templateDoc);
      if (!resolved.version) {
        throw new Error('様式PDFのバージョンを判別できませんでした（想定と異なるフォーム項目です）。差し替えた様式を確認するか、様式を同梱のものにリセットしてから再度お試しください。');
      }
      state.gnr.templateVersion = resolved.version; // 生成時点の実測結果でキャッシュを最新化する
      var fieldMap = resolved.map;
      var partVLabels = gnrPartVLabels(); // 直前でtemplateVersionを更新したため、この時点の値を反映する

      // 欄のフィット判定用フォント。テンプレート（差し替え可）の実測に使うだけで、
      // 実際の描画は後段でoutDocに埋め込んだ別インスタンスを使う（標準フォントの
      // メトリクスはどちらのドキュメントに埋め込んでも同じ値になる）。
      return templateDoc.embedFont(PDFLib.StandardFonts.Helvetica).then(function(measureFont) {
        var form = templateDoc.getForm();

        var fieldPlan = [
          { name: fieldMap.tracking,    value: f.tracking,        label: 'Tracking number' },
          { name: fieldMap.date,        value: f.date,            label: 'Date' },
          { name: fieldMap.intendedUse, value: f.intendedUse,     label: 'Intended use code' },
          { name: fieldMap.description, value: f.description,     label: 'Description' },
          { name: fieldMap.companyName, value: f.companyName,     label: partVLabels.companyName },
          { name: fieldMap.title,       value: f.submitterTitle,  label: partVLabels.title },
          { name: fieldMap.name,        value: f.submitterName,   label: partVLabels.name },
          { name: fieldMap.phone,       value: f.submitterPhone,  label: partVLabels.phone },
          { name: fieldMap.email,       value: f.submitterEmail,  label: partVLabels.email },
          { name: fieldMap.date40,      value: f.submitterDate,   label: partVLabels.date40 }
        ];

        // 1) 各欄が実際に収まるフォントサイズを実測で求める（フィット判定のロジック
        //    自体はgnrFitFontSize/gnrEstimateCharsOverとも無変更）。欄の実寸はテンプレート
        //    （同梱or差し替え）から実際に読み取るため、差し替え様式で欄の幅が違っても
        //    正しく判定される。GNR_FIT_MIN_FONT_SIZEでも収まらない場合は黙って切り捨てず、
        //    エラーメッセージ（あと何文字削る必要があるかの目安つき）でPDF生成を止める。
        //    2026-08-14: 焼き付け方式への変更に伴い、幅だけでなく描画位置（x, y, height）も
        //    必要なため、rect全体（gnrGetFieldRect）を保持するよう変更した。
        var errors = [];
        var plan = [];
        fieldPlan.forEach(function(item) {
          if (!item.value) return;
          if (!item.name) {
            // 候補名リストのどれとも一致せず論理項目が未解決（現状把握している
            // 3変種ではここに来ることはないが、将来の未知の変種に備えた安全網）。
            // pdf-libのgetTextField(null)がthrowする前にここで検知し、
            // わかりやすいエラーメッセージで生成を止める（黙って値を捨てない）。
            errors.push(item.label + ' に対応する欄がこの様式PDFに見つかりませんでした。');
            return;
          }
          var field = form.getTextField(item.name);
          var rect = gnrGetFieldRect(field);
          var maxWidth = rect != null ? Math.max(rect.width - GNR_FIT_PADDING_X, 1) : null;
          var size = maxWidth != null ? gnrFitFontSize(measureFont, item.value, maxWidth) : GNR_FIT_MAX_FONT_SIZE;
          if (size == null) {
            var charsOver = gnrEstimateCharsOver(measureFont, item.value, maxWidth);
            errors.push(item.label + ' が長すぎて欄に収まりません（' + GNR_FIT_MIN_FONT_SIZE +
              'ptまで縮小しても収まりません。目安として約' + charsOver + '文字短くしてください）。');
            return;
          }
          plan.push({ rect: rect, value: item.value, size: size });
        });
        if (errors.length) {
          throw new Error(errors.join('\n'));
        }

        // Option AチェックボックスのRectも読んでおく（差し替え様式に存在しなければ
        // form.getCheckBox()がここでthrowし、以降の描画処理には進まない）。
        var optionARect = gnrGetFieldRect(form.getCheckBox(fieldMap.optionA));

        // 2) 焼き付け先の新規PDFを作る。TSCA機能のtscaGeneratePdf()と同じ「新規PDFへ
        //    様式ページをコピーし、Widget注釈を除去してから直接描画」パターン
        //    （このgnrGeneratePdf()コメント冒頭・gnrRemoveWidgetAnnots()参照）。
        //    2026-09-25対応: 新版の様式PDFはページ1が記入対象の様式、ページ2〜4が
        //    フィールドを持たない日本語訳の説明ページ（pypdfで実測・Annots無しを確認済み）
        //    という4ページ構成で配布される。旧版は1ページのみ。差し替え様式のページ数に
        //    かかわらず「全ページをコピーして出力に残す（説明ページを黙って捨てない）・
        //    値の焼き込みとOption Aチェックの描画は常にページ0（様式ページ）のみに行う」
        //    という方針にするため、[0]固定ではなく実際のページ数ぶんコピーする。
        return PDFLib.PDFDocument.create().then(function(outDoc) {
          var pageIndices = templateDoc.getPages().map(function(_page, i) { return i; });
          return outDoc.copyPages(templateDoc, pageIndices).then(function(copiedPages) {
            copiedPages.forEach(function(p) { outDoc.addPage(p); });
            // Widget注釈の除去は様式ページ（ページ0）が主目的だが、念のため全ページに
            // 適用する（説明ページにはそもそもAnnotsが無いため実害は無い。将来様式の
            // レイアウトが変わってもこの処理で安全側に倒れるようにするため）。
            copiedPages.forEach(function(p) { gnrRemoveWidgetAnnots(p.node, outDoc.context); });

            return outDoc.embedFont(PDFLib.StandardFonts.Helvetica).then(function(drawFont) {
              var page = outDoc.getPage(0); // 値の焼き込み・Option Aチェックは常にページ0（様式ページ）のみ
              var black = PDFLib.rgb(0, 0, 0);

              // 3) フィット判定を通過した欄をすべて紙面へ直接焼き付ける。
              plan.forEach(function(item) {
                page.drawText(item.value, {
                  x: item.rect.x + GNR_FIT_PADDING_X / 2,
                  y: gnrTextBaselineY(item.rect, item.size),
                  size: item.size,
                  font: drawFont,
                  color: black
                });
              });

              // Option A（免責）のみチェックマークを描画する。Option B・undefined
              // （Noncommercial）は触らない（何も描画しない＝様式印字のチェックボックス枠
              // だけが残る、未記入の見た目のまま）。
              gnrDrawCheckMark(page, optionARect, black);

              return outDoc.save();
            });
          });
        });
      });
    }).then(function(bytes) {
      var blob = new Blob([bytes], { type: 'application/pdf' });
      var url = URL.createObjectURL(blob);
      var safeTracking = f.tracking ? f.tracking.replace(/[^0-9A-Za-z-]/g, '') : '';
      var filename = safeTracking
        ? ('CPSC_GNR_' + safeTracking + '.pdf')
        : ('CPSC_GNR_' + gnrFormatDateYYYYMMDD(new Date()) + '.pdf');
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function() { URL.revokeObjectURL(url); }, 4000);

      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
      document.getElementById('gnrDoneMsg').textContent = filename + ' をダウンロードしました。';
      state.gnr.completed = true;
      showGnrSub('gnrSubDone');
    }).catch(function(err) {
      console.error('GNR PDF generation error', err);
      alert('PDFの生成に失敗しました: ' + (err && err.message ? err.message : String(err)));
      btn.disabled = false;
      btn.textContent = 'PDFを生成してダウンロード';
    });
  });
}

/** GNR機能を初期状態に戻してホームへ */
function gnrStartOver() {
  state.gnr.form = null;
  state.gnr.completed = false;
  showSection('sectionHome');
}

/** PDFダウンロード完了後に「ホームへ」を選んだときの完全クリア。
 *  Tracking number・Descriptionをクリアすることで、次回 gnrEnterForm() が
 *  isFreshStartと判定し、Date・Intended use code・Part V欄を設定から再ロード・
 *  再初期化する（TSCA機能のtscaClearAfterComplete()と同じ考え方）。 */
function gnrClearAfterComplete() {
  state.gnr.form = null;
  state.gnr.completed = false;

  var trackingEl = document.getElementById('gnrTracking');
  if (trackingEl) trackingEl.value = '';
  var descEl = document.getElementById('gnrDescription');
  if (descEl) descEl.value = '';
  var checkEl = document.getElementById('gnrChildCheck');
  if (checkEl) checkEl.checked = false;
  var genBtn = document.getElementById('gnrGenerateBtn');
  if (genBtn) genBtn.disabled = true;
  gnrUpdateDescCount();
}

// -------------------------------------------------------
// CPSC書類（GNR）機能: イベント登録
// -------------------------------------------------------
window.addEventListener('load', function() {
  // v1.7.1: ホーム専用ボタンは廃止。CPSC書類はTSCA書類作成機能の入口にある
  // 様式選択画面（#sectionFormChoice）経由でのみ開く（openFormChoice()参照）。

  document.getElementById('backFromGnr').addEventListener('click', function() {
    // v1.7.1: 「戻る」は様式選択画面（#sectionFormChoice）に戻す（ホームへは戻さない）。
    // PDFダウンロード完了後（state.gnr.completed）に「戻る」を選んだ場合だけ、
    // 前回値が次回に残らないようフォームを完全クリアする（TSCA機能と同じ考え方）。
    // 作業途中（PDF未生成、またはPDF生成後に編集を再開してフラグが解除された状態）は
    // 従来どおり入力保持。
    if (state.gnr.completed) gnrClearAfterComplete();
    showSection('sectionFormChoice');
  });

  document.getElementById('gnrFileInput').addEventListener('change', function(e) {
    var file = e.target.files && e.target.files[0];
    gnrHandleFileSelect(file);
  });
  document.getElementById('gnrResetTemplateBtn').addEventListener('click', gnrResetTemplate);

  document.getElementById('gnrDescription').addEventListener('input', gnrUpdateDescCount);
  document.getElementById('gnrAiDescBtn').addEventListener('click', gnrGenerateDescription);

  document.getElementById('gnrGoToConfirmBtn').addEventListener('click', gnrGoToConfirm);

  document.getElementById('gnrChildCheck').addEventListener('change', function() {
    document.getElementById('gnrGenerateBtn').disabled = !this.checked;
  });
  document.getElementById('gnrGenerateBtn').addEventListener('click', gnrGeneratePdf);
  document.getElementById('gnrBackToFormBtn').addEventListener('click', function() {
    showGnrSub('gnrSubForm');
  });

  document.getElementById('gnrStartOverBtn').addEventListener('click', gnrStartOver);

  // フォーム内のどれかの欄を編集した時点でも「PDF完了」フラグを解除する
  // （TSCA機能の同様の保険と同じ考え方。編集済みの内容が「ホームへ」で黙って
  // クリアされる事故を防ぐ）。
  var gnrFormSub = document.getElementById('gnrSubForm');
  if (gnrFormSub) {
    ['input', 'change'].forEach(function(evt) {
      gnrFormSub.addEventListener(evt, function() { state.gnr.completed = false; });
    });
  }
});

// =========================================================
// 様式選択（TSCA / CPSC Goods Not Registered）機能（v1.7.1で追加）
//
// ユーザーレビューにより、CPSC書類（GNR）はホーム専用ボタンではなく「TSCA書類作成
// 機能の中の一様式」として統合することになった。ホームの「📄 AIでTSCA書類を作成する」
// （#tscaAiBtn）「TSCA証明書を手動で作成」（#tscaManualLink）のどちらから入っても、
// まずこの選択画面（#sectionFormChoice）を経由し、TSCA様式／CPSC GNR様式のどちらを
// 作るか選んでからそれぞれの既存フローへ進む。
//
// 【変えるのは入口・導線のみ】TSCA機能（tsca接頭辞の関数群）・GNR機能（gnr接頭辞の
// 関数群、PDF記入エンジン・安全ガード・テンプレ差し替え機構）の中身は一切変更していない。
// この選択画面から呼ぶのは既存の openTscaSection() / runTscaAiFromPageFlow() /
// openGnrSection() であり、いずれも既存の呼び出しパターン（TSCAフォーム内ボタンなど、
// 複数の入口から異なるbtn/msg要素を渡して呼ばれる設計）をそのまま利用しているだけで、
// 関数自体の定義は変更していない。
// =========================================================

/** 様式選択画面を開いた入口（'ai' = AIでTSCA書類を作成するボタン経由 /
 *  'manual' = TSCA証明書を手動で作成リンク経由）。選択画面で様式を選んだ後の
 *  分岐（AI読み取りを試みるかどうか）に使う。 */
state.formChoiceMode = 'manual';

/** 様式選択画面を開く。mode: 'ai' | 'manual'（呼び出し元のボタンに応じて渡す）。 */
function openFormChoice(mode) {
  state.formChoiceMode = mode;
  var msgEl = document.getElementById('formChoiceMsg');
  if (msgEl) msgEl.style.display = 'none';
  showSection('sectionFormChoice');
}

/** 様式選択画面で「AIでTSCA書類を作成する」入口からCPSC GNR様式を選んだ場合の
 *  AI読み取り処理。TSCA機能のrunTscaAiFromPageFlow()と同じ「開いているページを
 *  getPageInfo()で読み取り→AIに投げる→結果を入力欄にセットしてから対象セクションを
 *  開く」という進行構造だけを踏襲し、GNR側は単一の1行フィールド（Description）のみを
 *  扱うため、TSCA機能の関数は一切呼び出さず、既存のgnr接頭辞のAI呼び出し
 *  （gnrAiSystemPrompt/gnrCallAiJson、既にgnrGenerateDescription()で使用中のもの）を
 *  そのまま流用した独立版として実装した。getPageInfo()はTSCA専用ではなく、AI HS分析
 *  （startAiFlow）やTSCA機能から共通で呼ばれている既存の汎用関数であり、この関数も
 *  それを変更せず呼び出すだけである。
 *  btn: 処理中に無効化するボタン要素。msg: 進捗・エラーメッセージの表示先
 *  （様式選択画面の#formChoiceMsgを渡す）。 */
function gnrRunAiFromPageFlow(btn, msg) {
  if (!state.openaiKey) {
    // TSCA機能のrunTscaAiFromPageFlow()と同じ挙動: APIキー未設定時は画面遷移せず、
    // 現在の画面（様式選択画面）にエラーを表示して留まる。
    showMessage(msg, 'error', 'APIキーが未設定です。設定画面で OpenAI APIキーを入力してください。');
    msg.style.display = '';
    return;
  }

  btn.disabled = true;
  showMessage(msg, 'info', '分析中…');

  getPageInfo(function(pageInfo, errReason) {
    btn.disabled = false;
    msg.style.display = 'none';

    if (!pageInfo) {
      openGnrSection();
      var aiMsg1 = document.getElementById('gnrAiMsg');
      showMessage(aiMsg1, 'error', (errReason || 'ページ情報を取得できませんでした') + '。商品情報は手動で入力してください。');
      return;
    }

    var lines = [
      'Product URL: ' + pageInfo.url,
      'Product name: ' + (pageInfo.productName || '')
    ];
    if (pageInfo.brand)       lines.push('Brand: ' + pageInfo.brand);
    if (pageInfo.condition)   lines.push('Condition: ' + pageInfo.condition);
    if (pageInfo.category)    lines.push('Category on site: ' + pageInfo.category);
    if (pageInfo.description) lines.push('Description: ' + pageInfo.description);

    gnrCallAiJson(gnrAiSystemPrompt(), lines.join('\n'), function(err, result) {
      // openGnrSection()は「Description・Tracking numberが両方空なら新規ドキュメント」
      // と判定してフォームを初期化する（gnrEnterForm()のisFreshStart判定）。この時点では
      // まだAI結果をDescription欄にセットしていないため、TSCA機能と同じ順序
      // （先にセクションを開いてから、結果を入力欄へセットする）を守る。
      openGnrSection();
      var aiMsg2 = document.getElementById('gnrAiMsg');
      if (err || !result) {
        showMessage(aiMsg2, 'error', 'AI呼び出しに失敗しました: ' + (err ? err.message : '不明なエラー') + '。商品情報は手動で入力してください。');
        return;
      }
      // 長さ超過時は1回だけ自動短縮リトライ→年齢表記ガード（TSCA共通基準）。
      // この時点でopenGnrSection()は既に実行済み（画面はGNRフォームへ遷移済み）なので、
      // 短縮リトライ中の進行表示は現在の画面上のaiMsg2（gnrAiMsg）に出す
      // （元のmsg要素は様式選択画面など既に非表示の画面のものであり得るため使わない）。
      gnrFinalizeAiDescription(result.description, aiMsg2, function(finalDescription, errText) {
        var descEl = document.getElementById('gnrDescription');
        descEl.value = finalDescription;
        gnrUpdateDescCount();
        showGnrAiResultBadge(true);
        if (errText) {
          showMessage(aiMsg2, 'error', errText);
          return;
        }
        // gnrFinalizeAiDescriptionがerrText無しで返す時点で
        // finalDescription.length <= gnrDescriptionLimits().strictMax < gnrDescriptionLimits().guideMax
        // （様式バージョンに対応する上限。submitter=60/70・certifier=30/35のいずれか）
        // が保証されるため、目安超過の警告は不要（常に目安以内で収まっている）。
        aiMsg2.style.display = 'none';
      });
    });
  });
}

// -------------------------------------------------------
// 様式選択機能: イベント登録
// -------------------------------------------------------
window.addEventListener('load', function() {
  document.getElementById('backFromFormChoice').addEventListener('click', function() {
    showSection('sectionHome');
  });

  document.getElementById('formChoiceTscaBtn').addEventListener('click', function() {
    var btn = document.getElementById('formChoiceTscaBtn');
    var msg = document.getElementById('formChoiceMsg');
    if (state.formChoiceMode === 'ai') {
      // 既存のrunTscaAiFromPageFlow()を無変更のまま、様式選択画面のbtn/msg要素を
      // 渡して呼び出す（TSCAフォーム内ボタンが自分自身のbtn/msgを渡すのと同じ設計）。
      // openSection=trueなので、処理完了後（成功・失敗どちらでも）openTscaSection()が
      // 呼ばれて既存のTSCAフォームへ進む。
      runTscaAiFromPageFlow(btn, msg, true);
    } else {
      openTscaSection();
    }
  });

  document.getElementById('formChoiceGnrBtn').addEventListener('click', function() {
    var btn = document.getElementById('formChoiceGnrBtn');
    var msg = document.getElementById('formChoiceMsg');
    if (state.formChoiceMode === 'ai') {
      gnrRunAiFromPageFlow(btn, msg);
    } else {
      openGnrSection();
    }
  });
});
