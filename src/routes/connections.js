const express = require('express');
const router = express.Router();
const ConnectionRequest = require('../models/ConnectionRequest');
const SavedRecruiter = require('../models/SavedRecruiter');
const RelationshipNote = require('../models/RelationshipNote');
const Recruiter = require('../models/Recruiter');
const { sharedContactFor } = require('../utils/contactSharing');
const connectionEnd = require('../services/connectionEnd');
const { SURVEY_CONTACTED, SURVEY_RESPECTFUL } = require('../content/endReasons');

const MAX_NOTE_LENGTH = 1000;

// Connections is the address-book side of the relationship; the Requests
// page (candidate-dashboard / recruiter-dashboard /requests) is where
// pending, declined and in-flight requests live. An entry here is either
// an accepted connection (a request accepted in either direction) or — for
// candidates — a saved recruiter, merged into one entry per person with one
// private note each. Notes are never visible to the other party.

function requireLogin(req, res, next) {
  if (req.session.candidateId || req.session.recruiterId) return next();
  if (req.method === 'GET') return res.redirect('/login');
  return res.status(403).json({ error: 'You must be logged in.' });
}

router.use(requireLogin);

// One-line banner after ending a connection (query flags set by POST /:id/end).
router.use((req, res, next) => {
  if (req.query.ended === '1') res.locals.flash = { text: 'Connection ended.' };
  else if (req.query.endError) res.locals.flash = { error: true, text: String(req.query.endError).slice(0, 200) };
  next();
});

// Where the contact-info request flow stands for this viewer on one
// connection: 'requested_by_me', 'requested_of_me', or 'none'.
function contactRequestState(request, viewerType) {
  if (request.contactRequestStatus !== 'requested') return 'none';
  return request.contactRequestedBy === viewerType ? 'requested_by_me' : 'requested_of_me';
}

function realCompany(company) {
  return company && company !== 'Not provided' ? company : null;
}

// Only requests still in play show on the Requests tab: what is waiting on
// this member, and what they are waiting on. Accepted and declined ones drop
// off (accepted ones become cards on the Connections tab).
function requestsFor(viewer, data, tabParam, list) {
  let waitingOnYou, waitingOnThem;
  if (viewer === 'candidate') {
    waitingOnYou = data.receivedRequests.filter((r) => r.status === 'pending' || (r.status === 'accepted' && r.fullAccessStatus === 'requested'));
    waitingOnThem = data.sentRequests.filter((r) => r.status === 'pending');
  } else {
    waitingOnYou = data.requests.filter((r) => r.status === 'pending' && r.initiatedBy !== 'recruiter');
    waitingOnThem = data.requests.filter((r) => (r.status === 'pending' && r.initiatedBy === 'recruiter') || (r.status === 'accepted' && r.fullAccessStatus === 'requested'));
  }
  const waitingCount = waitingOnYou.length + waitingOnThem.length;
  // Tabs: Connections (accepted), Saved (bookmarked, not connected; candidates only), Requests.
  const connectedList = list.filter((e) => e.connected);
  const savedList = list.filter((e) => e.saved && !e.connected);
  const tabs = viewer === 'candidate' ? ['connections', 'saved', 'requests', 'updates'] : ['connections', 'requests', 'updates'];
  const tab = tabs.includes(tabParam) ? tabParam : (waitingOnYou.length > 0 ? 'requests' : 'connections');
  return {
    waitingOnYou, waitingOnThem, pendingCount: waitingOnYou.length, waitingCount, tab,
    connectionCount: connectedList.length, savedCount: savedList.length,
    entries: tab === 'saved' ? savedList : connectedList
  };
}

// Updates tab data: the feed itself on that tab (then marked read), otherwise just the unread count for the tab pill.
async function feedFor(type, id, tab) {
  const updates = require('../services/updates');
  const feed = await updates.latest(type, id);
  if (tab === 'updates') await updates.markRead(type, id);
  return { feed };
}

// GET /connections
router.get('/', async (req, res) => {
  try {
    if (req.session.candidateId) {
      return await renderCandidateConnections(req, res);
    }
    return await renderRecruiterConnections(req, res);
  } catch (error) {
    console.error('Error loading connections:', error);
    res.status(500).send('Server error');
  }
});

async function renderCandidateConnections(req, res) {
  const candidateId = req.session.candidateId;

  const [accepted, saved, notes] = await Promise.all([
    ConnectionRequest.find({ candidateId, status: 'accepted' })
      .sort({ respondedAt: -1, createdAt: -1 })
      .populate('recruiterId'),
    SavedRecruiter.find({ candidateId }).populate('recruiterId'),
    RelationshipNote.find({ ownerType: 'candidate', ownerId: candidateId })
  ]);

  const noteByRecruiter = new Map(notes.map((n) => [n.otherId.toString(), n.note]));
  const entries = new Map();

  const entryFor = (recruiter) => {
    const id = recruiter._id.toString();
    if (!entries.has(id)) {
      entries.set(id, {
        key: recruiter.slug,
        name: `${recruiter.firstName} ${recruiter.lastName}`,
        company: realCompany(recruiter.company),
        // An invited free viewer has no public profile page to link to.
        slug: recruiter.accountTier === 'viewer' ? null : recruiter.slug,
        photoUrl: recruiter.profilePhotoUrl || null,
        initials: `${(recruiter.firstName || '?').charAt(0)}${(recruiter.lastName || '').charAt(0)}`.toUpperCase(),
        contact: null,
        contactRequest: 'none',
        connected: false,
        connectedAt: null,
        requestId: null,
        saved: false,
        savedAt: null,
        // Falls back to the note captured when they saved the recruiter,
        // until they've edited it here.
        note: noteByRecruiter.has(id) ? noteByRecruiter.get(id) : ''
      });
    }
    return entries.get(id);
  };

  accepted.forEach((r) => {
    if (!r.recruiterId) return;
    const entry = entryFor(r.recruiterId);
    if (!entry.connected) {
      entry.connected = true;
      entry.connectedAt = r.respondedAt || r.createdAt;
      entry.requestId = r._id.toString();
      entry.contact = sharedContactFor(r, 'candidate', r.recruiterId);
      entry.contactRequest = contactRequestState(r, 'candidate');
    }
  });

  saved.forEach((s) => {
    if (!s.recruiterId) return;
    const entry = entryFor(s.recruiterId);
    entry.saved = true;
    entry.savedAt = s.savedAt;
    if (!noteByRecruiter.has(s.recruiterId._id.toString()) && s.note) {
      entry.note = s.note;
    }
  });

  const list = Array.from(entries.values()).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  const requestsData = await require('./candidate-dashboard').buildRequestsData(candidateId);
  const rf = requestsFor('candidate', requestsData, req.query.tab, list);
  res.render('connections', {
    isCandidate: true,
    entries: list,
    title: 'Connections | PreCheckd',
    ...rf,
    ...(await feedFor('candidate', candidateId, rf.tab))
  });
}

async function renderRecruiterConnections(req, res) {
  const recruiterId = req.session.recruiterId;

  const recruiter = await Recruiter.findById(recruiterId);
  if (!recruiter) return res.redirect('/login');
  // A claim account has no real connections yet.
  if (recruiter.accountTier === 'unverified_claim') {
    return res.redirect('/recruiter-dashboard/claim');
  }

  const [accepted, notes] = await Promise.all([
    ConnectionRequest.find({ recruiterId, status: 'accepted' })
      .sort({ respondedAt: -1, createdAt: -1 })
      .populate('candidateId'),
    RelationshipNote.find({ ownerType: 'recruiter', ownerId: recruiterId })
  ]);

  const noteByCandidate = new Map(notes.map((n) => [n.otherId.toString(), n.note]));
  const entries = new Map();

  accepted.forEach((r) => {
    const candidate = r.candidateId;
    if (!candidate) return;
    const id = candidate._id.toString();
    if (entries.has(id)) return; // most recent accepted request wins

    entries.set(id, {
      key: r._id.toString(),
      name: `${candidate.firstName} ${candidate.lastName}`,
      company: null,
      slug: null,
      photoUrl: candidate.profilePhotoUrl || null,
      initials: `${(candidate.firstName || '?').charAt(0)}${(candidate.lastName || '').charAt(0)}`.toUpperCase(),
      contact: sharedContactFor(r, 'recruiter', candidate),
      contactRequest: contactRequestState(r, 'recruiter'),
      connected: true,
      connectedAt: r.respondedAt || r.createdAt,
      requestId: r._id.toString(),
      saved: false,
      savedAt: null,
      fullAccessStatus: r.fullAccessStatus === 'requested' &&
        r.fullAccessExpiresAt && r.fullAccessExpiresAt.getTime() < Date.now()
        ? 'none'
        : (r.fullAccessStatus || 'none'),
      note: noteByCandidate.get(id) || ''
    });
  });

  const list = Array.from(entries.values()).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  const requestsData = await require('./recruiter-dashboard').buildRequestsData(recruiterId);
  const rf = requestsFor('recruiter', requestsData, req.query.tab, list);
  res.render('connections', {
    isCandidate: false,
    entries: list,
    title: 'Connections | PreCheckd',
    ...rf,
    ...(await feedFor('recruiter', recruiterId, rf.tab))
  });
}

// POST /connections/note — save the owner's private note on one entry.
// Candidates identify an entry by recruiter slug; recruiters by the
// accepted connection request's id (candidate slugs aren't exposed to
// recruiters). Either way the note is only writable for someone who is
// actually in that person's address book.
router.post('/note', async (req, res) => {
  try {
    const { key } = req.body;
    const raw = typeof req.body.note === 'string' ? req.body.note.trim() : '';
    const note = raw.slice(0, MAX_NOTE_LENGTH);

    if (!key || typeof key !== 'string') {
      return res.status(400).json({ error: 'Missing entry.' });
    }

    let ownerType;
    let ownerId;
    let otherId;

    if (req.session.candidateId) {
      ownerType = 'candidate';
      ownerId = req.session.candidateId;

      const recruiter = await Recruiter.findOne({ slug: key });
      if (!recruiter) return res.status(404).json({ error: 'Not found.' });

      const [connected, saved] = await Promise.all([
        ConnectionRequest.exists({ candidateId: ownerId, recruiterId: recruiter._id, status: 'accepted' }),
        SavedRecruiter.exists({ candidateId: ownerId, recruiterId: recruiter._id })
      ]);
      if (!connected && !saved) return res.status(403).json({ error: 'Not in your Connections.' });

      otherId = recruiter._id;
    } else {
      ownerType = 'recruiter';
      ownerId = req.session.recruiterId;

      const request = await ConnectionRequest.findById(key).catch(() => null);
      if (!request || request.recruiterId.toString() !== ownerId || request.status !== 'accepted') {
        return res.status(403).json({ error: 'Not in your Connections.' });
      }

      otherId = request.candidateId;
    }

    // An emptied note is stored as '' rather than deleted, so clearing a
    // candidate's note doesn't let the older note captured at save time
    // (SavedRecruiter.note) resurface as the fallback.
    await RelationshipNote.findOneAndUpdate(
      { ownerType, ownerId, otherId },
      { note, updatedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving connection note:', error);
    res.status(500).json({ error: 'Something went wrong saving your note.' });
  }
});

// POST /connections/:id/end — either side ends an accepted connection with a required reason.
router.post('/:id/end', async (req, res) => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(req.params.id)) return res.status(404).send('Not found');
    const conn = await ConnectionRequest.findById(req.params.id);
    const side = req.session.candidateId ? 'candidate' : 'recruiter';
    const me = String(side === 'candidate' ? req.session.candidateId : req.session.recruiterId);
    const mine = conn && String(side === 'candidate' ? conn.candidateId : conn.recruiterId) === me;
    if (!mine) return res.status(404).send('Not found');
    const r = await connectionEnd.endConnection(conn, side, { reason: req.body.reason, note: req.body.note });
    res.redirect(r.ok ? '/connections?ended=1' : `/connections?endError=${encodeURIComponent(r.error)}`);
  } catch (error) {
    console.error('Error ending connection:', error);
    res.status(500).send('Server error');
  }
});

// The candidate's private 30-day survey about the recruiter.
async function loadSurveyConnection(req, res) {
  if (!req.session.candidateId || !/^[0-9a-f]{24}$/i.test(req.params.id)) { res.status(404).send('Not found'); return null; }
  const conn = await ConnectionRequest.findById(req.params.id);
  if (!conn || String(conn.candidateId) !== String(req.session.candidateId) || !conn.surveySentAt) { res.status(404).send('Not found'); return null; }
  return conn;
}
const surveyLocals = (conn, extra) => ({ title: 'A quick question | PreCheckd', conn, contactedOptions: SURVEY_CONTACTED, respectfulOptions: SURVEY_RESPECTFUL, errors: {}, form: {}, done: false, ...extra });

router.get('/:id/survey', async (req, res) => {
  try {
    const conn = await loadSurveyConnection(req, res);
    if (!conn) return;
    res.render('connection-survey', surveyLocals(conn, { done: !!conn.survey.answeredAt }));
  } catch (error) {
    console.error('Error loading survey:', error);
    res.status(500).send('Server error');
  }
});

router.post('/:id/survey', async (req, res) => {
  try {
    const conn = await loadSurveyConnection(req, res);
    if (!conn) return;
    if (conn.survey.answeredAt) return res.render('connection-survey', surveyLocals(conn, { done: true }));
    const { errors, value } = connectionEnd.validateSurvey(req.body);
    if (Object.keys(errors).length) return res.status(400).render('connection-survey', surveyLocals(conn, { errors, form: req.body }));
    await connectionEnd.saveSurvey(conn, value);
    res.render('connection-survey', surveyLocals(conn, { done: true }));
  } catch (error) {
    console.error('Error saving survey:', error);
    res.status(500).send('Server error');
  }
});

module.exports = router;
