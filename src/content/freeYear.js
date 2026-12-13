// The /free-year page (the free-first-year offer for tech professionals). Nothing here needs code to change.
//
// VIDEO: when the offer video is ready, upload the mp4 to the marketing bucket (precheckd-marketing, videos/) and set
// `video` to { file: 'name-without-.mp4' } (add poster: true if /img/<name>-poster.png exists). Leave it null and the page
// simply shows no video.
module.exports = {
  video: { file: 'PreCheckd Free Year' },
};
