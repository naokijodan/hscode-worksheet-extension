/**
 * test_declared_value.js — 申告価格の計算（販売価格 − 送料）機能のユニットテスト
 * （自己完結型、test_age_guard.js と同じ方式）。
 *
 * panel.js から sumShippingJpy() / computeDeclaredValue() / formatDeclaredValueNote()
 * のソースだけを正規表現で抜き出し、new Function() でサンドボックス評価する。
 * 3関数は互いに依存しない自己完結な実装にしてあるため、個別に抽出して評価できる。
 *
 * 実行方法: node test_declared_value.js
 */
var fs = require('fs');
var path = require('path');

var src = fs.readFileSync(path.join(__dirname, 'panel.js'), 'utf8');

function extractFunction(name) {
  var reStr = 'function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{';
  var re = new RegExp(reStr);
  var m = re.exec(src);
  if (!m) throw new Error('function not found in panel.js: ' + name);
  var start = m.index;
  var braceStart = src.indexOf('{', start);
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

var sumShippingJpySrc = extractFunction('sumShippingJpy');
var computeDeclaredValueSrc = extractFunction('computeDeclaredValue');
var formatDeclaredValueNoteSrc = extractFunction('formatDeclaredValueNote');

var sandbox = new Function(
  sumShippingJpySrc + '\n' +
  computeDeclaredValueSrc + '\n' +
  formatDeclaredValueNoteSrc + '\n' +
  'return { sumShippingJpy: sumShippingJpy, computeDeclaredValue: computeDeclaredValue, formatDeclaredValueNote: formatDeclaredValueNote };'
);
var fns = sandbox();
var sumShippingJpy = fns.sumShippingJpy;
var computeDeclaredValue = fns.computeDeclaredValue;
var formatDeclaredValueNote = fns.formatDeclaredValueNote;

var pass = 0, fail = 0;

function check(name, actual, expected) {
  var ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass++;
    console.log('PASS: ' + name + ' => ' + JSON.stringify(actual));
  } else {
    fail++;
    console.log('FAIL: ' + name);
    console.log('  expected: ' + JSON.stringify(expected));
    console.log('  actual:   ' + JSON.stringify(actual));
  }
}

// ---- sumShippingJpy ----

check(
  '画像の例: 2115+37+990 => 3142',
  sumShippingJpy(2115, 37, 990),
  3142
);

check(
  '文字列で入力された数値も合計できる',
  sumShippingJpy('2115', '37', '990'),
  3142
);

check(
  '空欄は0扱い（fuelのみ空欄）',
  sumShippingJpy(2115, 37, ''),
  2152
);

check(
  '全て空欄 => 合計0',
  sumShippingJpy('', '', ''),
  0
);

check(
  'null/undefinedも0扱い',
  sumShippingJpy(null, undefined, 100),
  100
);

check(
  '非数値文字列はNaN扱い経由で0扱い（仕様: 空/NaNは0）',
  sumShippingJpy('abc', 100, 0),
  100
);

check(
  '負数が1つでもあれば合計はNaN',
  isNaN(sumShippingJpy(-1, 100, 0)),
  true
);

check(
  '負数が複数でもNaN',
  isNaN(sumShippingJpy(-1, -2, -3)),
  true
);

check(
  '0のみ => 合計0',
  sumShippingJpy(0, 0, 0),
  0
);

check(
  '小数を含む合計',
  sumShippingJpy(100.5, 0, 0),
  100.5
);

// ---- computeDeclaredValue ----

// 画像の例: 販売80.00 USD、2115+37+990=3142円、レート157.89
var shipJpyForExample = sumShippingJpy(2115, 37, 990);
check(
  '正常系（画像の例）: shipUsd=19.90, declared=60.10',
  computeDeclaredValue(80.00, shipJpyForExample, 157.89),
  { ok: true, shipUsd: 19.90, declared: 60.10 }
);

check(
  '送料0（invalid_ship）',
  computeDeclaredValue(80.00, 0, 157.89),
  { ok: false, reason: 'invalid_ship' }
);

check(
  '送料が負数（invalid_ship）',
  computeDeclaredValue(80.00, -100, 157.89),
  { ok: false, reason: 'invalid_ship' }
);

check(
  '送料が数値でない文字列（invalid_ship）',
  computeDeclaredValue(80.00, 'abc', 157.89),
  { ok: false, reason: 'invalid_ship' }
);

check(
  'レートが0（invalid_rate）',
  computeDeclaredValue(80.00, 3142, 0),
  { ok: false, reason: 'invalid_rate' }
);

check(
  'レートが負数（invalid_rate）',
  computeDeclaredValue(80.00, 3142, -157.89),
  { ok: false, reason: 'invalid_rate' }
);

check(
  'レートが数値でない文字列（invalid_rate）',
  computeDeclaredValue(80.00, 3142, 'abc'),
  { ok: false, reason: 'invalid_rate' }
);

check(
  '販売価格が負数（invalid_price）',
  computeDeclaredValue(-10, 3142, 157.89),
  { ok: false, reason: 'invalid_price' }
);

check(
  '販売価格が数値でない文字列（invalid_price）',
  computeDeclaredValue('abc', 3142, 157.89),
  { ok: false, reason: 'invalid_price' }
);

check(
  '販売価格0は不正扱いではないが送料超過でship_exceeds_priceになる',
  computeDeclaredValue(0, 3142, 157.89),
  { ok: false, reason: 'ship_exceeds_price' }
);

check(
  '送料（USD換算）が販売価格を超える（ship_exceeds_price）',
  computeDeclaredValue(10, 3142, 157.89),
  { ok: false, reason: 'ship_exceeds_price' }
);

check(
  '送料と販売価格がちょうど同額 => declared=0（0未満ではないのでOK）',
  computeDeclaredValue(19.90, 3142, 157.89),
  { ok: true, shipUsd: 19.90, declared: 0 }
);

check(
  '丸め: 送料1000円/レート3で333.333...→333.33（declaredは負になりship_exceeds_price）',
  computeDeclaredValue(100, 1000, 3),
  { ok: false, reason: 'ship_exceeds_price' }
);

check(
  '丸め確認その2: declaredが負にならない組み合わせで丸めを見る',
  computeDeclaredValue(1000, 1000, 3),
  { ok: true, shipUsd: 333.33, declared: 666.67 }
);

check(
  '文字列の数値入力でも動作する',
  computeDeclaredValue('80.00', '3142', '157.89'),
  { ok: true, shipUsd: 19.90, declared: 60.10 }
);

check(
  'salePriceが空文字（Number("")===0）は invalid_price にはならずship_exceeds_priceになる',
  computeDeclaredValue('', 3142, 157.89),
  { ok: false, reason: 'ship_exceeds_price' }
);

// ---- formatDeclaredValueNote ----

var dvExample = {
  rate: 157.89,
  rateDate: '2026-09-18',
  rateSource: 'ECB',
  salePrice: 80.00,
  freightJpy: 2115,
  peakJpy: 37,
  fuelJpy: 990,
  shipJpy: 3142,
  shipUsd: 19.90,
  declared: 60.10,
  applied: true
};

check(
  'note文字列がECBレート付きで完全一致する',
  formatDeclaredValueNote(dvExample),
  'Sale price 80.00 USD − shipping 3,142 JPY (freight 2,115 + peak 37 + fuel 990) ' +
  '@ 157.89 JPY/USD (ECB 2026-09-18) = 19.90 USD → declared 60.10 USD'
);

check(
  'dvがnullなら空文字',
  formatDeclaredValueNote(null),
  ''
);

check(
  'dv.appliedがfalseなら空文字（未反映のまま印字しない）',
  formatDeclaredValueNote({ applied: false, rate: 157.89, rateDate: '2026-09-18',
    salePrice: 80, freightJpy: 2115, peakJpy: 37, fuelJpy: 990, shipJpy: 3142,
    shipUsd: 19.90, declared: 60.10 }),
  ''
);

check(
  'rateDateが無い場合は(manual rate)と表記する',
  formatDeclaredValueNote({
    applied: true, rate: 150, rateDate: '', rateSource: 'manual',
    salePrice: 100, freightJpy: 1000, peakJpy: 0, fuelJpy: 0,
    shipJpy: 1000, shipUsd: 6.67, declared: 93.33
  }),
  'Sale price 100.00 USD − shipping 1,000 JPY (freight 1,000 + peak 0 + fuel 0) ' +
  '@ 150.00 JPY/USD (manual rate) = 6.67 USD → declared 93.33 USD'
);

check(
  '4桁以上の送料も3桁区切りでカンマが入る（10,000円）',
  formatDeclaredValueNote({
    applied: true, rate: 150, rateDate: '2026-09-20', rateSource: 'ECB',
    salePrice: 200, freightJpy: 9000, peakJpy: 500, fuelJpy: 500,
    shipJpy: 10000, shipUsd: 66.67, declared: 133.33
  }),
  'Sale price 200.00 USD − shipping 10,000 JPY (freight 9,000 + peak 500 + fuel 500) ' +
  '@ 150.00 JPY/USD (ECB 2026-09-20) = 66.67 USD → declared 133.33 USD'
);

console.log('---');
console.log('Total: ' + (pass + fail) + ', Pass: ' + pass + ', Fail: ' + fail);
process.exit(fail > 0 ? 1 : 0);
