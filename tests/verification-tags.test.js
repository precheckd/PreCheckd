// What a recruiter is told about each job, degree and certification, and that a candidate cannot set it themselves.
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test';
const assert = require('assert');
const path = require('path');
const ejs = require('ejs');
const Candidate = require('../src/models/Candidate');
const { getFullCandidateView, getAnonymizedCandidateView } = require('../src/utils/candidateAnonymization');
const { educationTag } = require('../src/utils/verificationTags');
const jobClaims = require('../src/services/jobClaims');
const educationGuard = require('../src/services/educationGuard');
const { mergeEducation, educationForForm } = require('../src/routes/candidate-edit')._internals;
const vc = require('../src/services/verificationCases');

let n = 0; let failed = 0;
const t = async (name, fn) => { try { await fn(); n += 1; console.log('ok -', name); } catch (e) { failed += 1; console.log('FAIL -', name, e.message); } };
const oct = new Date('2026-10-20T15:00:00Z');
const cand = () => new Candidate({
  firstName: 'Ann', lastName: 'Lee', slug: 'ann-lee', email: 'a@x.test', phone: '1', bio: 'Hi', isIdentityVerified: true, isPhoneVerified: true, emailVerifiedAt: oct, facialRecognitionVerifiedAt: oct,
  workHistory: [
    { employerName: 'Zephyrco', jobTitle: 'Engineer', startDate: '2022-01', endDate: '2024-01', verified: true, verifiedAt: oct, verifiedVia: 'source' },
    { employerName: 'Beta', jobTitle: 'Analyst', startDate: '2020-01', endDate: '2021-12', verified: true, verifiedAt: oct, verifiedVia: 'documents' },
    { employerName: 'Old', jobTitle: 'Tech', startDate: '2018-01', endDate: '2019-12', verified: true, verifiedAt: oct },
    { employerName: 'Claimed', jobTitle: 'Boss', startDate: '2024-02' }],
  educationHistory: [
    { schoolName: 'State', degree: 'BS Biology', graduationDate: '2017-05', verified: true, verifiedAt: oct, verifiedVia: 'source' },
    { schoolName: 'WGU', degree: 'MS AI', graduationDate: '2027-10', enrollmentVerifiedAt: oct }],
  certifications: [{ name: 'Sec+', verified: true, verifiedAt: oct }, { name: 'Fake+' }],
});
const render = (file, data) => ejs.renderFile(path.join(__dirname, '../views', file), { levelName: (l) => l, ...data });
const skillsView = { tested: 1, titles: [], shown: [{ key: 'agile', label: 'Agile', level: 'Advanced', testedOn: 'Oct 2026', tiers: null }] };

(async () => {
  await t('the recruiter page tags every item with how and when', async () => {
    const html = await render('recruiter-candidate-profile.ejs', { pane: null, requestId: 'r', fullAccessStatus: 'none', references: [], skillsView, candidate: getFullCandidateView(cand()), video: null, resumeUrl: null, testPanel: { notice: null, hours: 72, max: 2, catalog: [], credits: { left: 1, total: 3 }, sent: [] } });
    if (process.env.OUT) require('fs').writeFileSync(process.env.OUT, html);
    for (const s of ['Verified with employer, Oct 2026', 'Verified by documents, Oct 2026', 'Verified, Oct 2026', 'Verified with school, Oct 2026', 'Enrollment verified, degree in progress, Oct 2026', 'Expected 2027-10', 'Tested, Oct 2026', 'Everything with a check was verified by PreCheckd']) assert.ok(html.includes(s), s);
    for (const s of ['ID', 'Face match', 'Email', 'Phone']) assert.match(html, new RegExp('vtag-ok">&#10003; ' + s + '<'));
    assert.strictEqual((html.match(/Not verified yet/g) || []).length, 2);
    assert.ok(!html.includes('a@x.test'));
  });
  await t('the search preview has the same tags and still hides names', async () => {
    const html = await render('candidate-search-profile.ejs', { skillsView, existingRequest: null, candidate: getAnonymizedCandidateView(cand()) });
    assert.ok(html.includes('Verified with employer, Oct 2026') && html.includes('Not verified yet'));
    for (const s of ['Zephyrco', 'Beta', 'WGU', 'Ann']) assert.ok(!html.includes(s), s);
  });
  await t('an enrolled student never counts as holding the degree', () => {
    const e = cand().educationHistory[1];
    assert.strictEqual(e.verified, false);
    assert.strictEqual(educationTag(e).text, 'Enrollment verified, degree in progress, Oct 2026');
  });
  await t('a form cannot verify a degree, and a saved one keeps its verification', () => {
    const saved = cand().educationHistory;
    const out = educationGuard.guardSubmitted([
      { schoolName: 'MIT', degree: 'PhD', graduationDate: '2010-01', verified: true, verifiedVia: 'source', verifiedAt: oct, enrollmentVerifiedAt: oct },
      { schoolName: 'State', degree: 'BS Biology', graduationDate: '2017-05' }], saved);
    assert.deepStrictEqual([out[0].verified, out[0].verifiedVia, out[0].verifiedAt, out[0].enrollmentVerifiedAt], [false, null, null, null]);
    assert.deepStrictEqual([out[1].verified, out[1].verifiedVia], [true, 'source']);
  });
  await t('the edit page keeps how it was verified and rejects forged values', () => {
    const c = cand();
    const out = mergeEducation([...educationForForm(c), { schoolName: 'MIT', degree: 'PhD', graduationDate: '2010-01', level: 'doctorate', verified: true, enrollmentVerifiedAt: oct, verifiedVia: 'source' }], c.educationHistory);
    assert.strictEqual(out[0].verifiedVia, 'source');
    assert.ok(out[1].enrollmentVerifiedAt);
    assert.deepStrictEqual([out[2].verified, out[2].verifiedVia, out[2].enrollmentVerifiedAt], [false, null, null]);
  });
  await t('a verified job keeps its confirmed end date and source', () => {
    const [a, b] = jobClaims.guardSubmitted([{ employerName: 'Zephyrco', jobTitle: 'Engineer', startDate: '2022-01', endDate: null, verifiedVia: 'documents' }, { employerName: 'New', jobTitle: 'X', startDate: '2020-01', endDate: '2021-01', verified: true, verifiedVia: 'source' }], cand().workHistory);
    assert.deepStrictEqual([a.endDate, a.verifiedVia], ['2024-01', 'source']);
    assert.deepStrictEqual([b.endDate, b.verified, b.verifiedVia], ['2021-01', false, null]);
  });
  await t('the staff toggle records the source, and enrollment leaves the degree unverified', async () => {
    const router = require('../src/routes/internal');
    const handler = router.stack.filter((l) => l.route && l.route.path === '/verify/:candidateId/toggle')[0].route.stack.slice(-1)[0].handle;
    const ready = require('../src/services/verificationReady'); const realReady = ready.isReady; const realFind = Candidate.findById;
    const updates = require('../src/services/updates'); updates.sweepCandidateLater = () => {};
    const c = cand(); c.save = async () => c; Candidate.findById = async () => c;
    const post = async (body) => { let to; await handler({ body, params: { candidateId: 'x' } }, { redirect: (u) => { to = u; }, status: () => ({ send: (m) => { to = m; } }) }); return to; };
    try {
      ready.isReady = () => ({ ready: true });
      await post({ category: 'workHistory', index: 3, via: 'documents' });
      assert.deepStrictEqual([c.workHistory[3].verified, c.workHistory[3].verifiedVia], [true, 'documents']);
      await post({ category: 'workHistory', index: 3 });
      assert.deepStrictEqual([c.workHistory[3].verified, c.workHistory[3].verifiedVia], [false, null]);
      await post({ category: 'educationHistory', index: 1, via: 'enrolled' });
      assert.deepStrictEqual([c.educationHistory[1].verified, c.educationHistory[1].enrollmentVerifiedAt], [false, null]);
      await post({ category: 'educationHistory', index: 1, via: 'enrolled' });
      assert.ok(c.educationHistory[1].enrollmentVerifiedAt && !c.educationHistory[1].verified);
      await post({ category: 'educationHistory', index: 1, via: 'source' });
      assert.deepStrictEqual([c.educationHistory[1].verified, c.educationHistory[1].enrollmentVerifiedAt], [true, null]);
      ready.isReady = () => ({ ready: false });
      assert.match(await post({ category: 'workHistory', index: 3, via: 'enrolled' }), /not_ready/);
      assert.strictEqual(c.workHistory[3].verified, false);
    } finally { ready.isReady = realReady; Candidate.findById = realFind; }
  });
  await t('staff screens render the choices', async () => {
    const c = cand();
    const html = await render('internal-verify-detail.ejs', { candidate: c, readiness: { ready: true }, caseNotice: null, items: [], kinds: {}, outcomes: {}, noteMsg: '', noteSaved: false, conductCount: 0, csrfToken: 'x' });
    assert.ok(html.includes('Enrollment verified — click to undo') && html.includes('Verified with employer — click to undo') && html.includes('Documents only'));
    const src = require('fs').readFileSync(path.join(__dirname, '../views/internal-verification-case.ejs'), 'utf8');
    assert.ok(src.includes('name="via" value="source"') && src.includes('name="via" value="documents"'));
    assert.strictEqual(vc.resolve.length, 3);
  });
  console.log(`\n${n} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
