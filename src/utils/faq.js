// Short question-and-answer blocks for public pages. The same list feeds the visible text and the FAQPage markup,
// so what search engines and AI tools read always matches what a visitor sees. Answers are plain text.

function faqJsonLd(items) {
  const list = (items || []).filter((f) => f && f.q && f.a);
  if (!list.length) return '';
  const data = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: list.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  };
  return '<script type="application/ld+json">' + JSON.stringify(data).replace(/</g, '\\u003c') + '</script>';
}

module.exports = { faqJsonLd };
