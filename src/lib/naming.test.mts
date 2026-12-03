import { canUseEnglishCase, englishTitleCase, formatFilename, nativeScript, parseCitation } from './naming.ts';

function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
}
function test(name: string, run: () => void) {
  run();
  console.log('PASS', name);
}

const fields = { family: 'Reed', given: 'Alma', title: 'The Clockmaker’s Shelf: Notes on Night Work', year: '2001' };
const expected = 'Reed, A_The Clockmakers Shelf Notes on Night Work_2001';

test('optional English title case retains proper names and capitalises title and subtitle boundaries', () => {
  equal(englishTitleCase('a signal between you and me: on NASA, iPhone and U.S. radio'),
    'A Signal Between You and Me: On NASA, iPhone and U.S. Radio');
  equal(englishTitleCase('the'), 'The');
  equal(englishTitleCase('to and from: as we move on'), 'To and From: As We Move On');
  equal(englishTitleCase('the state-of-the-art work of J. McGrew'), 'The State-of-the-Art Work of J. McGrew');
});

test('house style preserves case and removes title punctuation', () => {
  equal(formatFilename(fields).filename, expected);
  equal(formatFilename({ ...fields, given: 'Anne-Marie Béa', family: 'de León', title: 'Café / No. 2: After-hours?' }).filename,
    'de León, A-MB_Café No 2 After-hours_2001');
  equal(formatFilename({ family: '星光社', given: '', title: '四季：冬', year: '2003' }).filename, '星光社_四季 冬_2003');
  equal(formatFilename({ ...fields, given: 'A.M.' }).filename, expected.replace(', A_', ', AM_'));
});

test('rejects incomplete, undated or overlong filenames', () => {
  equal(formatFilename({ ...fields, year: '' }).problem, 'missing');
  equal(formatFilename({ ...fields, year: '01' }).problem, 'year');
  equal(formatFilename({ ...fields, title: '??' }).problem, 'missing');
  equal(formatFilename({ ...fields, family: '' }).problem, 'missing');
  equal(formatFilename({ ...fields, title: '海'.repeat(90) }).problem, 'length');
});

test('reads common single-author citations locally', () => {
  equal(formatFilename(parseCitation('Reed, Alma. The Clockmaker’s Shelf: Notes on Night Work. Arch Press, 2001.')!).filename, expected);
  equal(formatFilename(parseCitation('Reed, Alma. 2001. The Clockmaker’s Shelf: Notes on Night Work. Arch Press.')!).filename, expected);
  equal(formatFilename(parseCitation('Reed, A. (2001). The Clockmaker’s Shelf: Notes on Night Work. Arch Press.')!).filename, expected);
  equal(parseCitation('Reed, A. M. After Hours. Arch Press, 2001.')?.given, 'A. M');
  equal(parseCitation('Reed, Alma. 2001. “Night Work.” Journal of Clocks 1 (2): 1–9.')?.title, 'Night Work');
});

test('leaves uncertain or multiple authors, missing dates and excessive input for manual entry', () => {
  equal(parseCitation('An unsigned clock manual'), null);
  equal(parseCitation('Reed, Alma. After Hours. Arch Press.'), null);
  equal(parseCitation('Reed, Alma, and Kim Lee. After Hours. Arch Press, 2001.'), null);
  equal(parseCitation('Reed, Alma and Kim Lee. After Hours. Arch Press, 2001.'), null);
  equal(parseCitation('x'.repeat(1401)), null);
});

test('preserves full CJK given names and title typography in the same filename pattern', () => {
  equal(formatFilename({ family: '王', given: '小明', title: '《书名：副题》', year: '２０００年' }).filename, '王, 小明_书名 副题_2000');
  equal(formatFilename({ family: '小森', given: 'はるか', title: '『町の「灯」・港』', year: '二〇一九年' }).filename, '小森, はるか_町の灯・港_2019');
  equal(formatFilename({ family: '남궁', given: '서윤', title: '겨울의 기록', year: '2015년' }).filename, '남궁, 서윤_겨울의 기록_2015');
  equal(formatFilename({ family: 'Wang', given: 'Xiaoming', title: '书名', year: '2000' }).filename, 'Wang, X_书名_2000');
});

test('reads native citation punctuation, Gregorian years and explicit name boundaries', () => {
  const cn = parseCitation('王，小明：《海边：潮与岸》，星光出版社，２０００年。');
  equal(formatFilename(cn!).filename, '王, 小明_海边 潮与岸_2000');
  equal(formatFilename(parseCitation('王, 小明：《2001年的夏天：散记》，星光出版社，二零零五年。')!).filename,
    '王, 小明_2001年的夏天 散记_2005');
  equal(formatFilename(parseCitation('小森 はるか（２０１９年）『町の「灯」・港』灯書房。')!).filename, '小森, はるか_町の灯・港_2019');
  equal(formatFilename(parseCitation('남궁 서윤. (2015). 겨울의 기록: 빛과 길. 새봄출판사.')!).filename, '남궁, 서윤_겨울의 기록 빛과 길_2015');
  equal(formatFilename(parseCitation('海岸研究所：《灯塔志》，2008年。')!).filename, '海岸研究所_灯塔志_2008');
  equal(parseCitation('吴明. 江边的灯[M]. 星光出版社, 2018.')?.unresolvedCredit, '吴明');
});

test('keeps ambiguous native credits for review and avoids guessed dates or language', () => {
  equal(parseCitation('長谷川灯『あかりの町』架空書房、2012年。')?.unresolvedCredit, '長谷川灯');
  equal(parseCitation('남궁서윤. 『겨울의 기록』. ２０１５년.')?.unresolvedCredit, '남궁서윤');
  equal(parseCitation('王小明著：《灯塔》，二〇〇三年。')?.family, '');
  equal(parseCitation('李明，胡華：《灯塔》，二〇〇三年。')?.unresolvedCredit, '李明，胡華');
  equal(parseCitation('海岸研究所：《2008年的夏天》。')?.year, '');
  equal(parseCitation('小森 はるか『海の記録』1998年初版、2010年再版。')?.year, '');
  equal(nativeScript('山田太郎 藏書'), 'han');
  equal(nativeScript('海の記録'), 'kana');
  equal(nativeScript('겨울 漢江'), 'hangul');
  equal(nativeScript('記録の 밤'), 'mixed');
  equal(canUseEnglishCase('NASAと月'), false);
  equal(canUseEnglishCase('NASA and the Moon'), true);
});
