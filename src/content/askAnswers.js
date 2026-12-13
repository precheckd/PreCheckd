// The questions on /ask. Each row opens to the text answer on the left and, when the
// row has a video, the clip on the right. A row with video: null is text only; to add
// its clip later, upload the mp4 to the precheckd-marketing bucket under /videos and
// set video to { file: 'name-without-.mp4' } (add poster: true if /img/<name>-poster.png exists).
//
// Facts here must match src/content/chatKnowledge.md (the chat assistant's only source).
// tests/ask-page.test.js checks the launch prices against it. Keep claims to what the
// site does today, e.g. "recruiters are verified", never "every posting is verified".

const FEEDBACK_LINE = 'When a recruiter passes on you, or closes a job without choosing you, they have to pick an area for you to work on, and you see it.';

function costParagraphs(billingLive) {
  if (!billingLive) {
    return [
      'Browsing jobs is free. Recruiters and verified candidates pay a membership. The first 250 recruiters are Founders, with a lower yearly rate locked in while the membership stays active.',
      'Exact prices are shown on the signup page before you pay. Questions: hello@precheckd.com.'
    ];
  }
  return [
    'Browsing jobs is free. The first 1,000 candidates get their first year free with no card and no $79 verification fee; check the signup page to see if spots are left. After that year, membership is $15 a month or $120 a year, and only if you add a card. With no card, it simply ends and nothing is charged. Later candidates pay a one-time $79 verification fee (non-refundable once the ID check runs), then $15 a month or $120 a year, with a card at signup.',
    'Recruiters pay $249 a month or $1,999 a year. That includes 5 open job postings at a time and 3 test credits a month. Need more open postings? Add 10 total for $79 a month ($600 a year) or 25 total for $199 a month ($1,599 a year); for more than 25, contact us. Need more test credits? Just ask from your billing page and we will add them.',
    'The first 250 recruiters are Founders: a lower yearly rate, locked in while the membership stays active. The next 750 get Early Access, a reduced first year that then renews at the standard price. Spots left are shown on the recruiter signup page.'
  ];
}

function getAnswers({ billingLive = false } = {}) {
  return [
    {
      id: 'why-paying',
      q: 'Why am I paying?',
      featured: true,
      open: true,
      paras: [
        'We know times are tough, especially for people looking for a job. So you should know exactly where your money goes.',
        'Most job sites charge you and give you nothing you can check. Here, the money pays for things you can see.',
        'Recruiters go through an identity check, so you know a real person is behind the job. Your skills are proven by tests instead of claimed on a resume. And ' + FEEDBACK_LINE.charAt(0).toLowerCase() + FEEDBACK_LINE.slice(1) + ' No more silence.',
        'Messages are scanned for scams, bad actors get removed, and a scam checker shows how old a sender\'s domain is and whether we\'ve had reports about that address.',
        'Browsing jobs is free. Verifying, testing and applying are what the membership covers. Our motto is trust, but verify.'
      ],
      links: [{ href: '#cost', label: 'See the prices' }],
      video: { file: 'ask-why-paying', poster: true }
    },
    {
      id: 'what-is',
      q: 'What is PreCheckd?',
      paras: [
        'PreCheckd is a hiring site for technical and IT roles where recruiters and candidates are both identity-verified. Recruiters can search candidates by verified skills and levels. Candidates can browse jobs and know the recruiter behind each one is a verified person.',
        'Candidates prove their skills with tests that run from Basic to Expert.'
      ],
      links: [{ href: '/candidate-signup', label: 'Get verified' }, { href: '/recruiter-landing', label: 'I\'m a recruiter' }],
      video: { file: 'ask-what-is-precheckd', poster: true }
    },
    {
      id: 'signup',
      q: 'How do I sign up?',
      paras: [
        'Candidate signup takes a few minutes. You enter your email, add your details, confirm your phone by text message, then complete the identity check with a government-issued photo ID and a live selfie. Last, you review everything and finish.',
        'The video walks through each screen. Recruiters are verified separately, starting from the recruiter page.'
      ],
      links: [{ href: '/candidate-signup', label: 'Get verified' }, { href: '/recruiter-landing', label: 'I\'m a recruiter' }],
      video: { file: 'Pre+Checkd+01+Candidate+Signup', poster: false }
    },
    {
      id: 'verification',
      q: 'How does verification work?',
      paras: [
        'You confirm your email, confirm your phone by text message, then complete an identity check with a government-issued photo ID and a live selfie. The check is run by our partner, Stripe Identity. It usually takes a few minutes.',
        'Recruiters do not see your ID documents. For now, only US government-issued IDs can be verified, and you must be at least 18.',
        'Jobs and degrees on your profile are checked too. We first try to confirm them with the employer or school, which takes about a week. If that does not work, we ask you for help, such as documents.'
      ],
      links: [{ href: '/safety', label: 'Safety Center' }],
      video: null // clip planned: ask-how-verification-works
    },
    {
      id: 'cost',
      q: 'What does it cost?',
      paras: costParagraphs(billingLive),
      links: [],
      video: null
    },
    {
      id: 'skill-tests',
      q: 'How do the skill tests work?',
      paras: [
        'Each skill has up to four tests: Basic, Intermediate, Advanced and Expert. You start at Basic, and passing a test unlocks the next one. You pass a test with at least 80% of the questions right. Tests draw from a question bank, so no two attempts are the same.',
        'The Expert exam is longer with a much higher pass line: 19 of 20 correct earns Master, and all 20 earns Grandmaster.',
        'Our test provider checks each attempt for suspected cheating or AI use. A flagged attempt is held and a person at PreCheckd reviews it before anyone sees it. A flag alone is not a finding.'
      ],
      links: [{ href: '/skills-explained', label: 'Skills explained' }],
      video: { file: 'ask-skill-tests', poster: true }
    },
    {
      id: 'skill-levels',
      q: 'What do the skill levels mean?',
      paras: [
        'Foundational means you handle the core, entry-level questions. Intermediate means everyday, working-level questions. Advanced means you handle working-level questions and can solve some of the hard ones.',
        'Master means you passed the Expert exam. Grandmaster means you answered every Expert question correctly, and it is a badge on top of Master.',
        'You choose which skills recruiters can see. Recruiters never see a percentage for a skill test, and results older than 12 months show as needing a retake.'
      ],
      links: [{ href: '/skills-explained', label: 'Skills explained' }],
      video: null // clip planned: ask-skill-levels
    },
    {
      id: 'privacy',
      q: 'Who can see my information?',
      paras: [
        'Recruiters see candidates in anonymized form until a candidate accepts a connection. Your email and phone number are not on your profile. Contact details are shared with another member only after you connect and choose to share them, and you can end a connection at any time.',
        'We never sell your information and do not share it with third parties for marketing. A public verification page is optional, and it shows first name and last initial only.'
      ],
      links: [{ href: '/privacy', label: 'Privacy Policy' }],
      video: null // clip planned: ask-who-sees-my-info
    },
    {
      id: 'apply',
      q: 'How do I apply to a job?',
      paras: [
        'You need to be fully verified: email, phone and identity. Each job lists up to three skills with a minimum level, and it can also ask for things like education, certifications, a shift or a work area.',
        'If you do not meet a requirement, the Apply button stays hidden and the job page tells you what is missing and links to the fix. When you meet them all, Apply turns on.',
        'If a job already has a full waiting list, applications pause until the recruiter clears it.'
      ],
      links: [{ href: '/jobs', label: 'Browse jobs' }],
      video: null
    },
    {
      id: 'no-hire',
      q: 'What if a recruiter doesn\'t pick me?',
      paras: [
        FEEDBACK_LINE + ' It is written as an area to work on, so you know what to improve.',
        'Recruiters also have to close out every job they post. If one passes the close date without recording an outcome, the job is closed after 14 days and every applicant still waiting is told that no one is listed as hired through PreCheckd.',
        'If the feedback you were given is not true, for example you were never interviewed, you can report it from your application.'
      ],
      links: [],
      video: null // clip planned: ask-no-hire
    },
    {
      id: 'recruiters',
      q: 'I\'m a recruiter. What do I get?',
      paras: [
        'You can search candidates by verified skills and levels, post jobs, and ask a connected candidate to take a test. Candidates see that you are an identity-verified recruiter.',
        'In return, you close out every job you post, and you tell each applicant you pass on an area to work on. That is what candidates are paying to get here.'
      ],
      links: [{ href: '/recruiter-landing', label: 'For recruiters' }],
      video: null
    },
    {
      id: 'post-job',
      q: 'How do I post a job?',
      paras: [
        'Posting is a short guided form in seven steps: describe the role, pick up to three skills, name the company, set the job details, show the pay, set requirements, then review and post. The system suggests skills from your description, and you confirm each one.',
        'Pay is required, and so is the company\'s own website. Education and certifications you require are verified. You can also add an optional finalist test at no extra charge. The video walks through each step.'
      ],
      links: [{ href: '/recruiter-landing', label: 'For recruiters' }],
      video: { file: 'Pre+Checkd+02+Post+A+Job', poster: false }
    },
    {
      id: 'review-applicants',
      q: 'How do I review applicants?',
      paras: [
        'Open any posting\'s applicant count to see everyone who applied, with their stage and job test score. Everyone listed has already met every requirement, and you can open each person\'s full profile.',
        'Move people through Applied, Screening, Interviewing, Offer and Hired. If someone is not a fit, you pick the reason, and the candidate sees it. You can also send finalist tests to up to five applicants. The video walks through each screen.'
      ],
      links: [{ href: '/recruiter-landing', label: 'For recruiters' }],
      video: { file: 'Pre+Checkd+03+Review+Applicants', poster: false }
    },
    {
      id: 'failed-test',
      q: 'What if I fail a test?',
      paras: [
        'You can retake each test once every 60 days, and the Expert exam once every 90 days. The latest published result counts. Tests draw from a question bank, so a retake will not be the same questions.',
        'You choose which skills recruiters can see.'
      ],
      links: [{ href: '/skills-explained', label: 'Skills explained' }],
      video: null
    }
  ];
}

module.exports = { getAnswers };
