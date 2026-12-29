const winston = require('winston');

const sendJson = require('./send_json');
const UserError = require('./user_error');

const redirect = (response, target) => {
  response.writeHead(302, { location: target, 'cache-control': 'no-store' });
  response.end();
};

// For handling logging in and out
module.exports = class AccountHandler {

  constructor(options) {
    this.accounts = options.accounts;
  }

  handleLogin(request, response) {
    if (!this.accounts.enabled) return redirect(response, '/?login=unavailable');
    const target = new URL(request.url, 'http://localhost').searchParams.get('return');
    redirect(response, this.accounts.start(response, target));
  }

  async handleCallback(request, response) {
    if (!this.accounts.enabled) return redirect(response, '/?login=unavailable');
    const query = new URL(request.url, 'http://localhost').searchParams;
    try {
      const target = await this.accounts.finish(request, response, query.get('code'), query.get('state'));
      redirect(response, target);
    } catch (err) {
      winston.warn('login failed', { error: err.message });
      redirect(response, '/?login=failed');
    }
  }

  async handleLogout(request, response) {
    // Without this check, any site could log people out
    if (!await this.accounts.userOf(request)) throw new UserError(401, 'You are not logged in.');
    await this.accounts.end(request, response);
    sendJson(response, 200, {});
  }

};
