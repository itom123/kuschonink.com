import { englishTitleCase, formatFilename, parseCitation } from './naming.ts';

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
