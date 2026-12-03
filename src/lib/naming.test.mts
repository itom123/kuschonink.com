import { canUseEnglishCase, compactReference, englishTitleCase, formatFilename, nativeScript, parseCatalogueFields, parseCitation, parsePastedReference } from './naming.ts';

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

const pastedName = (s: string) => {
  const parts = parsePastedReference(s);
  return parts && formatFilename(parts).filename;
};

test('pasted records use the byline, including editors, and discard standalone download metadata', () => {
  const contents = 'Ada Rowan _ notes towards a garden -- Mira Lane (editor) -- Paper, 2018 -- Field Press';
  const noise = ' -- isbn13 9780000000000 -- ' + 'd4'.repeat(16) + ' -- reader.example.org';
  equal(compactReference(contents + noise), contents);
  equal(compactReference('Title\nMira Lane\nisbn13 9780000000000\n' + 'd4'.repeat(16) + '\n2018'), 'Title\nMira Lane\n2018');
  equal(pastedName(contents + noise), 'Lane, M_Ada Rowan Notes Towards a Garden_2018');
  equal(pastedName(contents + noise + '.epub'), 'Lane, M_Ada Rowan Notes Towards a Garden_2018');
  equal(pastedName('Summer Light -- Alma J Hill -- 2013.pdf'), 'Hill, AJ_Summer Light_2013');
  equal(compactReference('Summer Light -- Alma Hill -- 2013 -- ' + 'f'.repeat(32) + '.pdf'), 'Summer Light -- Alma Hill -- 2013');
  equal(pastedName('Summer Light (Volume 8) (Observatory Studies (8)) -- Alma J Hill; Ada Rowan; Chris -- Field Press, 2013'),
    'Hill, AJ_Summer Light_2013');
  equal(pastedName('The Glass Garden (Volume 2) -- Lena de la Cruz -- 2016'), 'de la Cruz, L_The Glass Garden Volume 2_2016');
  equal(pastedName('Le chant de la mer -- Claire Martin -- Paris, 2019'), 'Martin, C_Le chant de la mer_2019');
});

test('digital compilation date takes precedence over source-edition lists', () => {
  equal(pastedName('河岸笔记 -- 冯晓兰 -- eBook compilation v2.0 -- 2011-04-06 -- sources 海潮出版社1998版、2004重印 -- example.mobi'),
    '冯, 晓兰_河岸笔记_2011');
  equal(pastedName('海面 -- 欧阳星河 -- 版本 v2.1 -- ２０１３年 -- 來源 海星出版社2001年'), '欧阳, 星河_海面_2013');
  equal(pastedName('港の灯 -- 山田花子 -- 青空書房, ２０１８年'), '山田, 花子_港の灯_2018');
  equal(pastedName('눈과 길 -- 김서현 -- 바람출판사, 2016년'), '김, 서현_눈과 길_2016');
  equal(pastedName('海面 -- 徐晓明 -- sources 东岸出版社1998年、2002年'), null);
  equal(pastedName('海面 -- 李明，胡華 -- 2004'), null);
  equal(pastedName('港の灯 -- 望月あおい -- 青空書房, 2018'), null);
  equal(pastedName('Another Work -- Mira Lane -- First edition, 2001 -- New edition, 2004'), null);
  equal(pastedName('Another Work -- Mira Lane -- isbn13 9780000000000'), null);
  equal(pastedName('Reed, Alma. The Clockmaker’s Shelf: Notes on Night Work. Arch Press, 2001.'), expected);
});

test('partial records retain lookup evidence and missing bylines do not shift the publisher into the author field', () => {
  equal(parseCatalogueFields('The Winter Shore -- Ada May Ellis (editor) -- Field Books')?.family, 'Ellis');
  equal(parseCatalogueFields('The Winter Shore -- Ada May Ellis (editor) -- Field Books')?.year, '');
  equal(parseCatalogueFields('The Winter Shore -- Unknown Author -- Field Books -- 2011'), null);
  equal(parseCatalogueFields('The Winter Shore -- Field Press, New York -- 2011'), null);
  equal(parseCatalogueFields('The Winter Shore -- isbn13 9780000000000 -- Field Press -- 2011'), null);
  equal(compactReference('Sources of Light -- Ada Ellis -- 2019 -- Sources: an archive from 1982\n' + 'notes '.repeat(300)), 'Sources of Light -- Ada Ellis -- 2019');
  equal(compactReference('Title line\nAda Ellis\n2019\n来源版本：1982旧本'), 'Title line\nAda Ellis\n2019');
});

test('respects explicit metadata labels and distinguishes titles from reversed credits', () => {
  equal(pastedName('Year: 2017 -- Author: Diana Ray -- Title: June Lane'), 'Ray, D_June Lane_2017');
  equal(pastedName('Title: June Lane -- Author: Diana Ray -- Year: 2017'), 'Ray, D_June Lane_2017');
  equal(pastedName('Title: June Lane\r\nYear: 2017\r\nAuthor: Diana Ray'), 'Ray, D_June Lane_2017');
  equal(pastedName('Diana Ray -- Liana’s Mirror -- 2017'), 'Ray, D_Lianas Mirror_2017');
  equal(pastedName('By the Sea -- Diana Ray -- 2017'), 'Ray, D_By the Sea_2017');
  equal(pastedName('Diana Ray and Lina Grace -- By the Sea -- 2017'), 'Ray, D_By the Sea_2017');
  equal(pastedName('作者：赵云萍 -- 书名：冬天的海岸 -- 年份：2014'), '赵, 云萍_冬天的海岸_2014');
  equal(pastedName('赵云萍 -- 冬天的海岸 -- 2014'), '赵, 云萍_冬天的海岸_2014');
  equal(pastedName('Diana Ray -- June Lane -- 2017'), null);
  equal(pastedName('朱红 -- 王明 -- 2017'), null);
  equal(pastedName('June Lane -- Unknown Author -- 2017'), null);
  equal(pastedName('June Lane -- Meadow Press -- 2017'), null);
});
