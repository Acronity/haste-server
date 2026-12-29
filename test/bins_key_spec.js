/* global describe, it */

var assert = require('assert');

var Bins = require('../lib/bins');
var Generator = require('../lib/key_generators/random');

describe('bins', function() {

  describe('randomKey', function() {

    it('should choose a key of the proper length', function() {
      var bins = new Bins({ keyLength: 6, keyGenerator: new Generator() });
      assert.equal(6, bins.acceptableKey().length);
    });

    it('should choose a default key length', function() {
      var bins = new Bins({ keyGenerator: new Generator() });
      assert.equal(bins.keyLength, Bins.defaultKeyLength);
    });

  });

});
