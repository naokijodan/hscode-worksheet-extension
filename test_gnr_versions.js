/**
 * test_gnr_versions.js — CPSC GNR機能の様式バージョン対応（v1.9.2、2026-09-25、
 * 同日中に候補名リスト方式へ再改修）のユニットテスト（自己完結型）。
 *
 * 対象: gnrResolveFieldMap() / gnrDetectFormVersionFromNames() / gnrVersionLabel() /
 *       gnrPartVLabels() / gnrDescriptionLimits() / GNR_FIELD_CANDIDATES /
 *       GNR_REQUIRED_LOGICAL_FIELDS / GNR_REQUIRED_FIELD_LABELS。
 *
 * 背景（2026-09-25の再改修）: 当初は版ごとに固定のフィールド名マップを1つだけ持つ方式
 * （GNR_FIELD_SUBMITTER / GNR_FIELD_CERTIFIER）だったが、FedEx公式APAC版
 * （official_apac_gnr.pdf、md5=863f808010b0e47e61b99e2233e16ab0）を実測したところ、
 * 見た目は中井さん提供版と同じ現行レイアウトなのに内部フィールド名が第3の変種
 * （'34 Submitter Company Name'等）であることが判明し、旧方式ではnull（判別不能・
 * 差し替え拒否）になってしまうことを確認した。そのため「論理項目ごとに、既知の
 * 変種の実測フィールド名を候補として並べ、実際のAcroFormフィールド名一覧との完全
 * 一致で解決する」方式（GNR_FIELD_CANDIDATES / gnrResolveFieldMap）に変更した。
 * このテストは3変種（旧版submitter・中井さん提供版certifier・公式APAC版certifier）
 * すべてで正しく解決できること、および候補名解決の安全側動作（未知名・部分一致・
 * 系統混在はすべて失敗する）を確認する。
 *
 * 既存のtest_age_guard.js等と同じ方式: panel.js全体をrequireせず、対象コードの
 * ソース範囲だけをpanel.jsから文字列で切り出し、new Function()でサンドボックス評価する
 * （panel.jsはビルド無しのvanilla JSで、chrome.*等ブラウザ専用グローバルに依存する
 * 箇所が多いため）。
 *
 * 実行方法: node test_gnr_versions.js
 */
var fs = require('fs');
var path = require('path');

var src = fs.readFileSync(path.join(__dirname, 'panel.js'), 'utf8');

function extractRange(startMarker, endMarkerFunctionName) {
  var start = src.indexOf(startMarker);
  if (start === -1) throw new Error('start marker not found in panel.js: ' + startMarker);

  var fnRe = new RegExp('function\\s+' + endMarkerFunctionName + '\\s*\\([^)]*\\)\\s*\\{');
  var fnMatch = fnRe.exec(src.slice(start));
  if (!fnMatch) throw new Error('end function not found in panel.js: ' + endMarkerFunctionName);
  var fnStartAbs = start + fnMatch.index;
  var braceStart = src.indexOf('{', fnStartAbs);
  var depth = 0;
  var i = braceStart;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  return src.substring(start, i);
}

// GNR_FIELD_CANDIDATES の定義から gnrPartVLabels() の閉じ括弧までを1ブロックとして
// 抜き出す（候補名リスト・必須項目定義・解決ロジック・ラベル関連関数一式が含まれる）。
var blockSrc = extractRange('var GNR_FIELD_CANDIDATES = {', 'gnrPartVLabels');

// gnrPartVLabels()/gnrDescriptionLimits()が参照する state.gnr.templateVersion 用の
// 最小フェイクstate。テストごとに templateVersion を書き換えて呼び出す。
var fakeState = { gnr: { templateVersion: null } };

var sandbox = new Function(
  'state',
  blockSrc + '\n' +
  'return { GNR_FIELD_CANDIDATES: GNR_FIELD_CANDIDATES, GNR_REQUIRED_LOGICAL_FIELDS: GNR_REQUIRED_LOGICAL_FIELDS, ' +
  'GNR_REQUIRED_FIELD_LABELS: GNR_REQUIRED_FIELD_LABELS, gnrResolveFieldMap: gnrResolveFieldMap, ' +
  'gnrDetectFormVersionFromNames: gnrDetectFormVersionFromNames, ' +
  'gnrVersionLabel: gnrVersionLabel, ' +
  'gnrPartVLabels: gnrPartVLabels };'
);
var mod = sandbox(fakeState);

// gnrDescriptionLimits()はGNR_FIELD_CANDIDATESブロックより後ろ（GNR_DESCRIPTION_*定数と
// 一緒）に定義されているため、別途そのブロックも抜き出す。
var descLimitsBlockSrc = extractRange('var GNR_DESCRIPTION_GUIDE_MAX = 70;', 'gnrDescriptionLimits');
var descLimitsSandbox = new Function(
  'state',
  descLimitsBlockSrc + '\nreturn { gnrDescriptionLimits: gnrDescriptionLimits, ' +
  'GNR_DESCRIPTION_LIMITS: GNR_DESCRIPTION_LIMITS };'
);
var descMod = descLimitsSandbox(fakeState);

var pass = 0, fail = 0;
function check(name, actual, expected) {
  var ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass++;
    console.log('PASS: ' + name);
  } else {
    fail++;
    console.log('FAIL: ' + name);
    console.log('  expected: ' + JSON.stringify(expected));
    console.log('  actual:   ' + JSON.stringify(actual));
  }
}

// ---------------------------------------------------------
// 実測フィールド名一覧（3変種）
// ---------------------------------------------------------

// 旧版（submitter。data/cpsc_gnr_template_v1_submitter.pdf、pypdf実測）
var oldNames = [
  'Tracking number', 'date', 'Option A  product is not regulated by this agency',
  'Option B  Data is not required', 'undefined', 'Intended use code', 'Description',
  '5 Product IDSKUproduct codemodel numberserial numberregistered number',
  '35 Submitter company name', '36 Submitter title', '37 Submitter name',
  '38 Submitter phone number', '39 Submitter email address', '40 Date', 'Text1'
];

// 中井さん提供版（certifier系統・実装1。"CPSC Form Not Registered 日本語訳付(4).pdf"、pypdf実測）
var nakaiNames = [
  'Tracking Number', 'Date MMDDYYYY', 'Option A  Product is not regulated by this agency',
  'Option B  Data is not required per agency guidance', 'Intended Use Code',
  'Intended Use Code_2', 'Description', 'Description_2',
  '34 Certifier Company Name', '35 Certifier Title', '36 Certifier Name',
  '37 Certifier Phone Number', '38 Certifier Email Address', '39 Date MMDDYYYY',
  '40 Certifier Signature', 'Check Box1', 'Check Box2'
];

// FedEx公式APAC版（certifier系統・実装2。official_apac_gnr.pdf、
// md5=863f808010b0e47e61b99e2233e16ab0、pypdf実測、2026-09-25入手）。
// 見た目はcertifier系統（Part V見出しは"CERTIFIER INFORMATION"）だが、内部
// フィールド名は"Submitter"表記という第3の変種。
var officialNames = [
  'Tracking Number', 'Date', 'Option A  Product is not regulated by this agency',
  'Option B  Data is not required per agency guidance', 'Intended Use Code',
  'Intended Use Code_2', 'Description', 'Description_2',
  '34 Submitter Company Name', '35 Submitter Title', '36 Submitter Name',
  '37 Submitter Phone Number', '38 Submitter Email Address', '39 Date',
  'Signature1', 'Check Box3', 'Check Box4', 'Check Box5', 'Check Box6', 'Check Box7', 'Check Box8'
];

var unknownNames = ['Foo', 'Bar', 'SomeOtherField'];
var emptyNames = [];

// ---------------------------------------------------------
// 1) gnrResolveFieldMap() — 3変種それぞれで正しく解決できること
// ---------------------------------------------------------

check('旧版(submitter) → version=submitter', mod.gnrResolveFieldMap(oldNames).version, 'submitter');
check('旧版(submitter) → companyName解決値', mod.gnrResolveFieldMap(oldNames).map.companyName, '35 Submitter company name');
check('旧版(submitter) → date解決値', mod.gnrResolveFieldMap(oldNames).map.date, 'date');
check('旧版(submitter) → date40解決値', mod.gnrResolveFieldMap(oldNames).map.date40, '40 Date');

check('中井さん提供版(certifier) → version=certifier', mod.gnrResolveFieldMap(nakaiNames).version, 'certifier');
check('中井さん提供版(certifier) → companyName解決値', mod.gnrResolveFieldMap(nakaiNames).map.companyName, '34 Certifier Company Name');
check('中井さん提供版(certifier) → date解決値', mod.gnrResolveFieldMap(nakaiNames).map.date, 'Date MMDDYYYY');
check('中井さん提供版(certifier) → date40解決値', mod.gnrResolveFieldMap(nakaiNames).map.date40, '39 Date MMDDYYYY');

check('公式APAC版(certifier・第3変種) → version=certifier（当初の固定マップ方式ではnullになっていた）',
  mod.gnrResolveFieldMap(officialNames).version, 'certifier');
check('公式APAC版 → companyName解決値(Submitter表記だがcertifier扱い)',
  mod.gnrResolveFieldMap(officialNames).map.companyName, '34 Submitter Company Name');
check('公式APAC版 → tracking解決値(中井さん提供版と共有文字列)',
  mod.gnrResolveFieldMap(officialNames).map.tracking, 'Tracking Number');
check('公式APAC版 → date解決値(第3の候補"Date")', mod.gnrResolveFieldMap(officialNames).map.date, 'Date');
check('公式APAC版 → date40解決値(第3の候補"39 Date")', mod.gnrResolveFieldMap(officialNames).map.date40, '39 Date');
check('公式APAC版 → optionA解決値(中井さん提供版と共有文字列)',
  mod.gnrResolveFieldMap(officialNames).map.optionA, 'Option A  Product is not regulated by this agency');

// ---------------------------------------------------------
// 2) 候補名解決の安全側動作 — 未知名・空・部分一致は通らないこと
// ---------------------------------------------------------

check('無関係なフィールド名一覧 → version=null(判別不能)', mod.gnrResolveFieldMap(unknownNames).version, null);
check('無関係なフィールド名一覧 → missingRequiredは必須5項目すべて',
  mod.gnrResolveFieldMap(unknownNames).missingRequired.length, 5);
check('空配列 → version=null(判別不能)', mod.gnrResolveFieldMap(emptyNames).version, null);

// 部分一致は通らないこと（例: '34 Submitter Company Name Extra'のような余分な文字が
// 付いた名前は、候補文字列と完全一致しないため未解決のまま）。
(function() {
  var partialMatchNames = oldNames.map(function(n) {
    return (n === '35 Submitter company name') ? '35 Submitter company name Extra' : n;
  });
  var r = mod.gnrResolveFieldMap(partialMatchNames);
  check('companyNameに余分な文字が付いた部分一致 → 完全一致しないため未解決・version=null',
    r.version, null);
})();

// 大文字小文字違いは通らないこと（大文字小文字無視はしない仕様）。
(function() {
  var caseMismatchNames = oldNames.map(function(n) {
    return (n === '35 Submitter company name') ? '35 SUBMITTER COMPANY NAME' : n;
  });
  var r = mod.gnrResolveFieldMap(caseMismatchNames);
  check('companyNameの大文字小文字違い → 完全一致しないため未解決・version=null',
    r.version, null);
})();

// companyNameのみ一致・optionAは不在のケース（必須項目が1つでも欠ければ全体がnull）
check('companyNameのみ一致(optionA等が無い) → version=null',
  mod.gnrResolveFieldMap(['35 Submitter company name', 'Description']).version, null);

// ---------------------------------------------------------
// 3) 系統混在（想定外の破損・偽装テンプレート）は通らないこと
// ---------------------------------------------------------

// 旧版の必須項目(tracking/optionA/intendedUse)はそのままに、companyNameだけ
// certifier系統の文字列にすり替えた、意図的に破損させたフィールド名一覧。
(function() {
  var mixedNames = oldNames.map(function(n) {
    return (n === '35 Submitter company name') ? '34 Certifier Company Name' : n;
  });
  var r = mod.gnrResolveFieldMap(mixedNames);
  check('系統混在(tracking等はsubmitter系統・companyNameだけcertifier系統) → version=null(安全側で拒否)',
    r.version, null);
})();

// 新旧全フィールドを単純に足し合わせた一覧（両方の完全な組が同時に存在する場合）。
// 各論理項目は候補配列の先頭（=submitter系統）から一致するため、系統は一貫して
// submitterになり、正常に解決される（これは「破損」ではなく「submitterの完全な
// フィールド一式がたまたま全部含まれている」ケースであり、拒否すべき混在ではない）。
(function() {
  var unionNames = oldNames.concat(nakaiNames);
  var r = mod.gnrResolveFieldMap(unionNames);
  check('新旧全フィールドの単純な和集合 → 各項目とも候補配列の先頭(submitter系統)で一貫して解決される',
    r.version, 'submitter');
})();

// ---------------------------------------------------------
// 4) gnrDetectFormVersionFromNames() — gnrResolveFieldMapの薄いラッパー
// ---------------------------------------------------------
check('gnrDetectFormVersionFromNames(旧版)', mod.gnrDetectFormVersionFromNames(oldNames), 'submitter');
check('gnrDetectFormVersionFromNames(中井さん提供版)', mod.gnrDetectFormVersionFromNames(nakaiNames), 'certifier');
check('gnrDetectFormVersionFromNames(公式APAC版)', mod.gnrDetectFormVersionFromNames(officialNames), 'certifier');
check('gnrDetectFormVersionFromNames(不明)', mod.gnrDetectFormVersionFromNames(unknownNames), null);

// ---------------------------------------------------------
// 5) gnrVersionLabel(version) — 表示ラベル
// ---------------------------------------------------------
check('gnrVersionLabel(submitter)', mod.gnrVersionLabel('submitter'), '旧版・Submitter様式');
check('gnrVersionLabel(certifier)', mod.gnrVersionLabel('certifier'), '現行版・Certifier様式');
check('gnrVersionLabel(null)', mod.gnrVersionLabel(null), '様式不明');
check('gnrVersionLabel(未知の値)', mod.gnrVersionLabel('xyz'), '様式不明');

// ---------------------------------------------------------
// 6) gnrPartVLabels() — state.gnr.templateVersionに応じた確認画面ラベル
// ---------------------------------------------------------
fakeState.gnr.templateVersion = 'certifier';
check('gnrPartVLabels() certifier時のcompanyNameラベル', mod.gnrPartVLabels().companyName, '34 Certifier Company Name');
check('gnrPartVLabels() certifier時のdate40ラベル', mod.gnrPartVLabels().date40, '39 Date');

fakeState.gnr.templateVersion = 'submitter';
check('gnrPartVLabels() submitter時のcompanyNameラベル', mod.gnrPartVLabels().companyName, '35 Submitter company name');
check('gnrPartVLabels() submitter時のdate40ラベル', mod.gnrPartVLabels().date40, '40 Date');

fakeState.gnr.templateVersion = null;
check('gnrPartVLabels() 未判別時はsubmitter既定', mod.gnrPartVLabels().companyName, '35 Submitter company name');

// ---------------------------------------------------------
// 7) gnrDescriptionLimits() — バージョン別のDescription文字数上限
//    （中井さん提供版・公式APAC版はどちらも'certifier'として同じ上限を使う）
// ---------------------------------------------------------
fakeState.gnr.templateVersion = 'submitter';
check('gnrDescriptionLimits() submitter', descMod.gnrDescriptionLimits(), { guideMax: 70, strictMax: 60 });

fakeState.gnr.templateVersion = 'certifier';
check('gnrDescriptionLimits() certifier(中井さん提供版・公式APAC版で共通)', descMod.gnrDescriptionLimits(), { guideMax: 35, strictMax: 30 });

fakeState.gnr.templateVersion = null;
check('gnrDescriptionLimits() 未判別時はsubmitter既定にフォールバック', descMod.gnrDescriptionLimits(), { guideMax: 70, strictMax: 60 });

fakeState.gnr.templateVersion = 'nonexistent-version';
check('gnrDescriptionLimits() 未知の文字列でもsubmitter既定にフォールバック（例外を投げない）', descMod.gnrDescriptionLimits(), { guideMax: 70, strictMax: 60 });

['submitter', 'certifier'].forEach(function(v) {
  fakeState.gnr.templateVersion = v;
  var limits = descMod.gnrDescriptionLimits();
  check('strictMax < guideMax (' + v + ')', limits.strictMax < limits.guideMax, true);
});

// ---------------------------------------------------------
// 8) GNR_REQUIRED_FIELD_LABELS — 必須論理項目のラベルが揃っていること
// ---------------------------------------------------------
check('GNR_REQUIRED_FIELD_LABELSは必須論理項目5つすべてにラベルを持つ',
  mod.GNR_REQUIRED_LOGICAL_FIELDS.every(function(key) { return typeof mod.GNR_REQUIRED_FIELD_LABELS[key] === 'string' && mod.GNR_REQUIRED_FIELD_LABELS[key].length > 0; }),
  true);

console.log('---');
console.log('Total: ' + (pass + fail) + ', Pass: ' + pass + ', Fail: ' + fail);
process.exit(fail > 0 ? 1 : 0);
