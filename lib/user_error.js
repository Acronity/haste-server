// An error that may be shown to the visitor
module.exports = class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
