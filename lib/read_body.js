// The body of a request, or null when it is larger than maxBytes
module.exports = (request, maxBytes) => new Promise((resolve, reject) => {
  let chunks = [];
  let size = 0;
  request.on('error', reject);
  request.on('aborted', () => reject(new Error('aborted')));
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > maxBytes) chunks = [];
    else chunks.push(chunk);
  });
  request.on('end', () => {
    resolve(size > maxBytes ? null : Buffer.concat(chunks).toString('utf8'));
  });
});
