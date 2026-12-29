const winston = require('winston');

const sendJson = require('./send_json');
const UserError = require('./user_error');

// Turns a method into a route: errors become an answer instead of leaving the
// browser waiting, and only those meant for visitors are shown.
module.exports = (handler, name) => async (request, response) => {
  try {
    await handler[name](request, response);
  } catch (err) {
    if (err instanceof UserError) return sendJson(response, err.status, { message: err.message });
    winston.error('request failed', { handler: name, error: err.message });
    if (response.headersSent) return response.destroy();
    sendJson(response, 500, { message: 'Something went wrong!' });
  }
};
