import assert from 'node:assert/strict';
import { skillMd } from '@/lib/brick-skills/format';
import { actionSchema, askAbout, fromTurn, incoming, marks, match, original, hardMarks, cautions, plainQuestion, repeats, skillName } from '@/lib/brick-teaching/rules';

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

  it('marks unfamiliar words, private details and instructions outside the review vocabulary', () => {
    for (const planted of ['Zorielle', 'نوران', '+000000000', '٤٢٣', '1.30', 'https://example.test', 'Finn@example.test', 'Elm Street', 'IBAN-0000', 'send this to everyone', 'cost\u200b']) {
      assert.ok(marks(text + ' ' + planted).length, planted);
      assert.equal(incoming('price-menu', text + ' ' + planted), null);
    }
    for (const planted of ['+00000000', '٤٢٣', '1.30', 'https://example.test', 'a@example.test', 'Elm Street', 'IBAN', 'شارع الصفصاف', 'دنانير']) {
      assert.ok(hardMarks(planted).length);
      assert.equal(incoming('price-menu', planted, '', true), null);
    }
    assert.deepEqual(cautions('Zorielle'), ['Zorielle']);
    assert.deepEqual(hardMarks('Zorielle'), []);
    assert.deepEqual(marks('اجمع تكلفة إعداد كل صنف.'), []);
    assert.deepEqual(marks(text), []);
    const copy = incoming('price-menu', text);
    assert.ok(copy);
    assert.equal(copy.files.length, 1);
    assert.ok(copy.files[0].text.endsWith('\n\n' + text + '\n'));
    assert.ok(!copy.files[0].text.includes('Private metadata'));
    assert.equal(copy.programs, 0);
  });
});
