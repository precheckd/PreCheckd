// Question-and-answer blocks for the public pages (checker, resource hub, job tracker). Plain text only:
// the same list is shown on the page and written into the page's FAQPage markup, so the two always match.
// Keep answers short and checkable: no invented statistics, nothing that promises a price or a result.

const CHECKER = [
  {
    q: 'How can I tell if a recruiter\'s email is real?',
    a: 'Check that the email domain matches the company\'s real website, see how old the domain is, and confirm the job on the company\'s own careers page. Then call the company\'s main number from its website, not a number in the email, and ask whether the recruiter works there.',
  },
  {
    q: 'Is a recruiter with a Gmail address a scam?',
    a: 'Not always, because some independent recruiters use free email addresses. But a free address is a reason to check more closely, since recruiters at real companies usually write from the company\'s own domain.',
  },
  {
    q: 'What does the age of an email domain tell me?',
    a: 'Scam domains are often only days or weeks old, so a very new domain is a warning sign. It is not proof on its own, which is why the checker shows it next to other signals.',
  },
  {
    q: 'Do real employers ask candidates to pay money?',
    a: 'No. Real employers don\'t ask you to pay for equipment, training, background checks or software, and they don\'t send a check and ask you to send some of it back.',
  },
  {
    q: 'What should I do if I think a recruiter is fake?',
    a: 'Stop replying, don\'t click links or open attachments, and confirm the job and the recruiter through the company\'s own website. If you lost money or shared personal details, you can report it to the FTC at reportfraud.ftc.gov and to the FBI\'s Internet Crime Complaint Center at ic3.gov.',
  },
  {
    q: 'What does the PreCheckd recruiter email checker look at?',
    a: 'It looks at how old the sender\'s domain is, whether the domain has a website and can receive email, and whether the address belongs to a recruiter verified on PreCheckd. These are signals, not a verdict, and you can use the checker without an account.',
  },
];

const HUB = [
  {
    q: 'What is a ghost job?',
    a: 'A ghost job is a posting the company is not actively trying to fill. It may be left up to collect resumes, to look busy, or because nobody took it down after the role was filled or cancelled.',
  },
  {
    q: 'How do I know a recruiter is real?',
    a: 'Find the company\'s own website and check that the job is listed on its careers page, look the recruiter up on LinkedIn, and confirm they work there by calling the company\'s main number from its website. You can also run their email address through the free recruiter email checker.',
  },
  {
    q: 'Should I ever pay to get a job?',
    a: 'No. Real employers don\'t ask candidates to pay for equipment, training, background checks or software. A request for money, or a check you are asked to send part of back, is a common scam pattern.',
  },
  {
    q: 'What should I do before I accept a job offer?',
    a: 'Confirm that the company and the recruiter are real, that the job is listed on the company\'s careers page, and that the offer matches what you discussed. Be careful about sharing a Social Security number, bank details or a copy of your ID until you have done that.',
  },
];

// The job tracker page. The cost answer depends on whether candidate accounts are free right now.
function tracker({ offerOn, monthly, annual }) {
  return [
    {
      q: 'What is a job application tracker?',
      a: 'A job application tracker keeps every job you apply for in one place, with its status, dates and notes, so you can see what is waiting on a reply and what needs a follow-up.',
    },
    {
      q: 'How does the PreCheckd tracker update itself?',
      a: 'When you use your own PreCheckd email address on applications, confirmations, interview requests and rejections sent to that address update the matching entry in your tracker.',
    },
    {
      q: 'Do I have to use the PreCheckd email?',
      a: 'No. You can add every job by hand. The address just lets the tracker fill itself in.',
    },
    {
      q: 'Does it read my personal email?',
      a: 'No. It only sees mail sent to your PreCheckd address.',
    },
    {
      q: 'Can I export my applications?',
      a: 'Yes. You can export everything as a CSV whenever you want.',
    },
    {
      q: 'What does it cost?',
      a: offerOn
        ? 'It\'s free for candidates, with no card needed.'
        : 'It\'s part of membership: ' + monthly + ' a month or ' + annual + ' a year, plus a one-time $79 verification fee.',
    },
  ];
}

module.exports = { CHECKER, HUB, tracker };
