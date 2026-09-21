/**
 * test_order_pick.js — 発送画面・販売履歴からの商品選択機能（v1.9.0）の
 * DOM非依存な純粋関数のユニットテスト（自己完結型、test_age_guard.js /
 * test_declared_value.js と同じ方式）。
 *
 * panel.js から parseItemIdFromHref() / parseItemIdsFromText() / parseUsdPrice() /
 * dedupeCandidates() のソースだけを正規表現で抜き出し、new Function() で
 * サンドボックス評価する。4関数とも互いに依存しない自己完結な実装にしてあるため、
 * 個別に抽出して評価できる（extractOrderItemsFromDom()自体はDOM依存でjsdomが
 * 使えない前提のためテスト対象から外し、DOM非依存の部品側を手厚くテストする
 * 方針＝タスク仕様の「後者を推奨」に従った）。
 *
 * 注意: panel.js内にはchrome.scripting.executeScript用に同じロジックを複製した
 * orderPickPageExtractFunc()（ネストした同名関数を含む）が別途存在するが、
 * extractFunction()はsrc全体から最初にマッチした宣言（＝トップレベルの
 * テスト対象関数）だけを抜き出すため、ここでは影響しない。
 *
 * テストデータはすべて架空の値（実在の商品番号・購入者情報等は含まない）。
 *
 * 実行方法: node test_order_pick.js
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

var parseItemIdFromHrefSrc = extractFunction('parseItemIdFromHref');
var parseItemIdsFromTextSrc = extractFunction('parseItemIdsFromText');
var parseUsdPriceSrc = extractFunction('parseUsdPrice');
var dedupeCandidatesSrc = extractFunction('dedupeCandidates');

var sandbox = new Function(
  parseItemIdFromHrefSrc + '\n' +
  parseItemIdsFromTextSrc + '\n' +
  parseUsdPriceSrc + '\n' +
  dedupeCandidatesSrc + '\n' +
  'return { parseItemIdFromHref: parseItemIdFromHref, parseItemIdsFromText: parseItemIdsFromText, ' +
  'parseUsdPrice: parseUsdPrice, dedupeCandidates: dedupeCandidates };'
);
var fns = sandbox();
var parseItemIdFromHref = fns.parseItemIdFromHref;
var parseItemIdsFromText = fns.parseItemIdsFromText;
var parseUsdPrice = fns.parseUsdPrice;
var dedupeCandidates = fns.dedupeCandidates;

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

// ---- parseItemIdFromHref ----

check(
  '相対パス /itm/番号',
  parseItemIdFromHref('/itm/398366096165'),
  '398366096165'
);

check(
  '絶対URL（クエリ付き）',
  parseItemIdFromHref('https://www.ebay.com/itm/137607673436?hash=xyz&var=1'),
  '137607673436'
);

check(
  '9桁の最小桁数',
  parseItemIdFromHref('https://www.ebay.com/itm/123456789'),
  '123456789'
);

check(
  '/itm/ が無ければnull',
  parseItemIdFromHref('https://www.ebay.com/sh/ord'),
  null
);

check(
  'null入力はnull',
  parseItemIdFromHref(null),
  null
);

check(
  '空文字はnull',
  parseItemIdFromHref(''),
  null
);

// ---- parseItemIdsFromText ----

check(
  '括弧付き12桁（CPaSS発送画面形式）',
  parseItemIdsFromText('サンプル商品タイトル\n(398366096165)').map(function(x) { return x.itemId; }),
  ['398366096165']
);

check(
  'ラベル付き（コロンあり・半角）2026-09-21仕様追加',
  parseItemIdsFromText('Item ID: 137607673436').map(function(x) { return x.itemId; }),
  ['137607673436']
);

check(
  'ラベル付き（全角コロン）',
  parseItemIdsFromText('Item ID：137607673436').map(function(x) { return x.itemId; }),
  ['137607673436']
);

check(
  'ラベル付き（コロンなし・スペースのみ）',
  parseItemIdsFromText('Item ID 137607673436').map(function(x) { return x.itemId; }),
  ['137607673436']
);

check(
  '大文字小文字を区別しない（item id）',
  parseItemIdsFromText('item id: 333333333333').map(function(x) { return x.itemId; }),
  ['333333333333']
);

check(
  '同一テキスト内に複数パターンが混在→出現順（index昇順）で返す',
  parseItemIdsFromText('(111111111111) の商品。関連: Item ID: 222222222222').map(function(x) { return x.itemId; }),
  ['111111111111', '222222222222']
);

check(
  '出現順が逆でも index 昇順で並ぶ',
  parseItemIdsFromText('Item ID: 222222222222 の商品。関連: (111111111111)').map(function(x) { return x.itemId; }),
  ['222222222222', '111111111111']
);

check(
  '一致しなければ空配列',
  parseItemIdsFromText('商品番号の記載がないテキストです'),
  []
);

check(
  '空文字は空配列',
  parseItemIdsFromText(''),
  []
);

check(
  'null入力は空配列',
  parseItemIdsFromText(null),
  []
);

check(
  '11桁（括弧内）はマッチしない',
  parseItemIdsFromText('(12345678901)'),
  []
);

// ---- parseUsdPrice ----

check(
  '「数字 USD」形式（CPaSS発送画面）',
  parseUsdPrice('80.00 USD'),
  80
);

check(
  '「$数字」形式（eBay Seller Hub、USD表記なし）2026-09-21仕様追加',
  parseUsdPrice('$35.89'),
  35.89
);

check(
  '「$ 数字」ドル記号と数字の間にスペース',
  parseUsdPrice('$ 35.89'),
  35.89
);

check(
  'カンマ区切りの「数字 USD」',
  parseUsdPrice('Price: 1,234.50 USD included'),
  1234.5
);

check(
  'カンマ区切りの「$数字」',
  parseUsdPrice('$1,234'),
  1234
);

check(
  '整数のみの「数字 USD」',
  parseUsdPrice('80 USD'),
  80
);

check(
  '一致しなければnull',
  parseUsdPrice('price not shown'),
  null
);

check(
  '空文字はnull',
  parseUsdPrice(''),
  null
);

check(
  'null入力はnull',
  parseUsdPrice(null),
  null
);

// ---- dedupeCandidates ----

check(
  '同じitemIdは最初の1件だけ残す',
  dedupeCandidates([
    { itemId: 'A', title: '1件目' },
    { itemId: 'B', title: '2件目' },
    { itemId: 'A', title: '3件目（重複・無視される）' }
  ]),
  [
    { itemId: 'A', title: '1件目' },
    { itemId: 'B', title: '2件目' }
  ]
);

check(
  '出現順を維持する（番号順にソートしない）',
  dedupeCandidates([
    { itemId: '999999999999', title: 'あとの番号が先に出現' },
    { itemId: '111111111111', title: '若い番号があとに出現' }
  ]).map(function(x) { return x.itemId; }),
  ['999999999999', '111111111111']
);

check(
  'itemIdが無い要素は無視する',
  dedupeCandidates([
    { itemId: '', title: '番号なし' },
    { title: 'itemIdプロパティ自体がない' },
    { itemId: 'A', title: '有効' }
  ]),
  [{ itemId: 'A', title: '有効' }]
);

check(
  '空配列は空配列',
  dedupeCandidates([]),
  []
);

check(
  'null入力は空配列',
  dedupeCandidates(null),
  []
);

check(
  'ソース1（href由来）を先に積んでおけばソース1のデータが優先される',
  dedupeCandidates([
    { itemId: 'X', title: 'ソース1（href由来のタイトル）', salePrice: 80 },
    { itemId: 'X', title: 'ソース2（テキスト由来のタイトル）', salePrice: null }
  ]),
  [{ itemId: 'X', title: 'ソース1（href由来のタイトル）', salePrice: 80 }]
);

console.log('---');
console.log('Total: ' + (pass + fail) + ', Pass: ' + pass + ', Fail: ' + fail);
process.exit(fail > 0 ? 1 : 0);
