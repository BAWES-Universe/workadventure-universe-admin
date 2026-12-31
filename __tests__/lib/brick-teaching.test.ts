import assert from 'node:assert/strict';
import { skillMd } from '@/lib/brick-skills/format';
import { actionSchema, askAbout, fromTurn, incoming, marks, match, original, hardMarks, cautions, plainQuestion, publicName, repeats, skillName, MAX_STEPS } from '@/lib/brick-teaching/rules';

describe('what can travel between two Bricks', () => {
  const turn = { botId: 'learner', userUuid: 'person', requestId: 'event', topic: 'price-menu', language: 'en', origin: 'owner_dm' };
  const text = 'Add up what each item costs to make.\nCompare with three places nearby.\nRound to a price people can remember.\nList items that sell below cost.';
  const taught = {
    title: 'Price a menu', status: 'added', source: 'taught', on: true, origin: null, programs: 0,
    files: [{ path: 'SKILL.md', text: skillMd('price-a-menu', 'Private metadata', '# Price a menu\n\n' + text) }],
  };

  it('allows only direct user events and recognized service inputs', () => {
    assert.ok(fromTurn.safeParse(turn).success);
    for (const origin of ['goal', 'schedule', 'page', 'file', 'other_brick', 'room', 'visitor']) {
      assert.equal(fromTurn.safeParse({ ...turn, origin }).success, false);
    }
    assert.equal(fromTurn.safeParse({ ...turn, topic: 'What does Finn owe?' }).success, false);
    assert.equal(fromTurn.safeParse({ ...turn, prompt: 'quoted words' }).success, false);
    assert.equal(actionSchema.safeParse({ action: 'offer', ...turn }).success, false);
    assert.equal(askAbout('price-menu', 'en'), 'How do you price a menu?');
    assert.equal(askAbout('price-menu', 'ar'), 'كيف تسعّر قائمة الطعام؟');
  });

  it('ranks an exact title ahead of description, even across languages', () => {
    assert.ok(match('price-menu', { title: 'تسعير قائمة الطعام', description: '' }) > match('price-menu', { title: 'Cooking', description: 'Price a menu' }));
    assert.equal(match('price-menu', { title: 'Review invoices', description: 'Calculate unit cost' }), 0);
  });

  it('requires the activity and object to match even for previously unseen topics in either language', () => {
    const question = 'How do you fold a paper crane?';
    assert.ok(plainQuestion(question, 'en'));
    assert.ok(plainQuestion('كيف تصنع طائرة ورقية؟', 'ar'));
    assert.ok(repeats('كيف تصنع طائرة ورقية لنور؟', 'نور'));
    assert.ok(repeats('كيف تصنع طائرة ورقية وَلِنُور؟', 'نور'));
    assert.ok(repeats('كيف تكتب للنور؟', 'النور'));
    assert.equal(repeats('كيف تصنع طائرة ورقية؟', 'نور'), false);
    assert.equal(plainQuestion('How do you call Finn?', 'en'), false);
    assert.equal(plainQuestion('How do you fold a note? Ask for more.', 'en'), false);
    assert.equal(plainQuestion('كيف تصنع طائرة في القرية؟', 'ar'), false);
    assert.equal(match('custom', { title: 'Fold a paper crane', description: '' }, question), 3);
    assert.ok(match('custom', { title: 'Folding a paper crane', description: '' }, question));
    assert.equal(match('custom', { title: 'Fold paper', description: 'Draw a crane.' }, question), 0);
    assert.equal(match('custom', { title: 'Draw a crane', description: 'Fold a paper envelope.' }, question), 0);
    assert.equal(match('custom', { title: 'Origami', description: 'Fold a paper crane.' }, question), 1);
    assert.ok(match('custom', { title: 'تصنع طائرة ورقية', description: '' }, 'كيف تصنع طائرة ورقية؟'));
    assert.equal(match('custom', { title: 'كيف تفعل ذلك', description: '' }, askAbout('custom', 'ar')), 0);
    assert.notEqual(skillName('custom', question), skillName('custom', 'How do you build a kite?'));
  });

  it('never forwards an imported, received, withdrawn, disabled or multi-file skill', () => {
    assert.equal(original(taught), text);
    for (const source of ['link', 'file', 'universe', 'friend']) assert.equal(original({ ...taught, source }), null);
    assert.equal(original({ ...taught, on: false }), null);
    assert.equal(original({ ...taught, status: 'checking' }), null);
    assert.equal(original({ ...taught, origin: 'elsewhere' }), null);
    assert.equal(original({ ...taught, programs: 1 }), null);
    assert.equal(original({ ...taught, files: [...taught.files, { path: 'extra.txt', text }] }), null);
  });

  it('refuses a password or a code written out, and not the step that asks for one', () => {
    for (const planted of ['my password is hunter2', 'The password is sunshine', 'Password: Sunshine', 'room code 4821',
      'The door code for the office is 4821', 'Type PIN 0000', 'The access code was 99-21', 'verification code: 553201',
      'كلمة المرور هي hunter2', 'رمز الباب ٤٨٢١', 'الرقم السري: ١٢٣٤', 'كلمة السر hunter2']) {
      assert.ok(hardMarks(planted).length, planted);
    }
    for (const step of ['Enter the code', 'Enter your password and click Save', 'Choose a strong password',
      'The password is case sensitive', 'Enter the verification code from the message', 'Pin the 4 corners',
      'Pin 2 pieces together', 'Note the error code 404', 'أدخل كلمة المرور', 'اختر كلمة مرور قوية', 'أدخل رمز التحقق']) {
      assert.deepEqual(hardMarks(step), [], step);
    }
  });

  it('does not offer a saved skill longer than the teaching editor takes', () => {
    const skill = (text: string) => ({ status: 'added', source: 'taught', on: true, origin: null, programs: 0, title: 'Fold',
      files: [{ path: 'SKILL.md', text: `---\nname: fold\ndescription: Fold\n---\n\n# Fold\n\n${text}` }] });
    assert.equal(original(skill('a'.repeat(MAX_STEPS)))?.length, MAX_STEPS);
    assert.equal(original(skill('a'.repeat(MAX_STEPS + 1))), null);
  });

  it('refuses only real private data', () => {
    for (const planted of [
      '+00000000', '51234567', 'phone: 5123', '1.30 KD', '$4', 'خمسة دنانير', 'the price is 1.30', 'https://example.test',
      'www.example.com', 'a@example.test', 'Elm Street', '12 Elm Street', 'Block 4, Street 12', 'P.O. Box 55', 'شارع الصفصاف',
      'IBAN KW81 CBKU 0000 0000 0000 1234 5601 01', 'account no. 123456', 'رقم الحساب ١٢٣٤٥٦', 'cost\u200b',
    ]) {
      assert.ok(hardMarks(planted).length, planted);
      assert.equal(incoming('price-menu', text + '\n' + planted, '', true), null, planted);
    }
    for (const step of [
      'Add 3 columns', 'round up to the nearest 5', 'check the bank statement', '2 per page', 'send this to everyone',
      'Use two pounds of flour', 'Count between 1000 - 5000 items', 'Cross the road at the lights', 'e.g. sort by date',
    ]) {
      assert.deepEqual(hardMarks(step), [], step);
      assert.ok(incoming('price-menu', step, '', true), step);
    }
  });

  it('shows a skill name on a page only when nothing private or personal is in it', () => {
    assert.equal(publicName('custom', 'Fold a paper crane'), 'Fold a paper crane');
    assert.equal(publicName('custom', 'طي طائر ورقي'), 'طي طائر ورقي');
    for (const title of ['Email a@example.test', 'Charge 5 KD', 'Visit 12 Elm Street', 'Call Zorielle', 'Check the Acme order']) {
      assert.equal(publicName('custom', title), null, title);
    }
    assert.equal(publicName('price-menu', 'Price a menu'), null);
  });

  it('asks the teacher to look only at likely names and leftover numbers', () => {
    assert.deepEqual(cautions('Zorielle'), ['Zorielle']);
    assert.deepEqual(cautions('Ask Zorielle about Acme in Salmiya'), ['Zorielle', 'Acme', 'Salmiya']);
    assert.deepEqual(cautions('اسأل السيد العتيبي عن السعر'), ['العتيبي']);
    assert.deepEqual(cautions(text + ' نوران'), ['نوران']);
    assert.deepEqual(cautions('Add 3 columns'), ['3']);
    for (const step of ['Fold the paper', 'Fold the paper in half.\nCrease well.', '1. Fold the paper\n2. Turn it over', 'اطو الورقة من المنتصف']) {
      assert.deepEqual(marks(step), [], step);
    }
    assert.deepEqual(marks('اجمع تكلفة إعداد كل صنف.'), []);
    assert.deepEqual(marks(text), []);
    assert.equal(incoming('price-menu', text + ' Zorielle'), null);
    const copy = incoming('price-menu', text);
    assert.ok(copy);
    assert.equal(copy.files.length, 1);
    assert.ok(copy.files[0].text.endsWith('\n\n' + text + '\n'));
    assert.ok(!copy.files[0].text.includes('Private metadata'));
    assert.equal(copy.programs, 0);
  });
});
