/**
 * PegPay Drop-in Browser SDK (IIFE / UMD)
 * Served at GET /sdk/v1/pipeg.js, GET /sdk/pipeg.js, and GET /pipeg-embed.js
 */
export const PIPEG_BROWSER_SDK_JS = `(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PiPeg = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var _config = {
    publishableKey: null,
    apiBase: (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : 'https://pi-gateway-app.pages.dev'
  };

  function assertInit() {
    if (!_config.publishableKey) {
      throw new Error('PiPeg: call PiPeg.init({ publishableKey }) before using PiPeg.');
    }
  }

  function init(opts) {
    opts = opts || {};
    if (!opts.publishableKey || typeof opts.publishableKey !== 'string' || !opts.publishableKey.startsWith('pk_')) {
      throw new Error('PiPeg.init requires a publishableKey starting with pk_test_ or pk_live_. Never pass a secret key in browser code.');
    }
    _config.publishableKey = opts.publishableKey.trim();
    if (opts.apiBase && typeof opts.apiBase === 'string') {
      _config.apiBase = opts.apiBase.replace(/\\/+$/, '');
    }
    return { publishableKey: _config.publishableKey, apiBase: _config.apiBase };
  }

  function apiPost(path, body, extraHeaders) {
    var headers = Object.assign({
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + _config.publishableKey
    }, extraHeaders || {});
    return fetch(_config.apiBase + path, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body || {})
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var msg = (data && data.error && data.error.message) || ('PegPay request failed (HTTP ' + res.status + ')');
          var err = new Error(msg);
          err.status = res.status;
          err.code = data && data.error && data.error.code;
          throw err;
        }
        return data;
      });
    });
  }

  function pay(opts) {
    opts = opts || {};
    assertInit();
    var onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};
    var onCancel = typeof opts.onCancel === 'function' ? opts.onCancel : function () {};
    var onError = typeof opts.onError === 'function' ? opts.onError : function () {};

    return apiPost('/v1/public/sdk/checkout', {
      productSlug: opts.productSlug || undefined,
      usdAmount: opts.usdAmount || undefined,
      customerHandle: opts.customerHandle || undefined,
      memo: opts.memo || undefined
    }).then(function (checkout) {
      var charge = checkout.charge;
      var quote = checkout.quote;
      var clientToken = checkout.clientToken;

      if (typeof window !== 'undefined' && window.Pi && typeof window.Pi.createPayment === 'function') {
        var ensurePaymentsScope = (typeof window.Pi.authenticate === 'function')
          ? Promise.resolve().then(function () { return window.Pi.init({ version: '2.0' }); }).then(function () {
              return window.Pi.authenticate(['username', 'payments'], function (payment) {
                try {
                  if (!payment || !payment.identifier) return;
                  fetch(_config.apiBase + '/api/v1/payments/incomplete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ identifier: payment.identifier, txid: payment.transaction && payment.transaction.txid ? payment.transaction.txid : undefined })
                  }).catch(function () {});
                } catch (e) {}
              });
            }).catch(function () {})
          : Promise.resolve();
        return ensurePaymentsScope.then(function () { return new Promise(function (resolve, reject) {
          window.Pi.createPayment({
            amount: quote.piAmount,
            memo: opts.memo || ('PegPay payment $' + Number(quote.usdAmount).toFixed(2)),
            metadata: { chargeId: charge.id, quoteId: quote.id }
          }, {
            onReadyForServerApproval: function (paymentId) {
              apiPost('/v1/public/sdk/charges/' + encodeURIComponent(charge.id) + '/approve', {
                piPaymentId: paymentId,
                clientToken: clientToken
              }).catch(function (err) {
                onError(err);
                reject(err);
              });
            },
            onReadyForServerCompletion: function (paymentId, txid) {
              apiPost('/v1/public/sdk/charges/' + encodeURIComponent(charge.id) + '/complete', {
                piPaymentId: paymentId,
                txid: txid,
                clientToken: clientToken
              }).then(function (res) {
                onSuccess(res);
                resolve(res);
              }).catch(function (err) {
                onError(err);
                reject(err);
              });
            },
            onCancel: function (paymentId) {
              var payload = { chargeId: charge.id, paymentId: paymentId };
              onCancel(payload);
              resolve({ cancelled: true, chargeId: charge.id });
            },
            onError: function (err) {
              onError(err);
              reject(err);
            }
          });
        }); });
      }

      // Outside Pi Browser: open hosted PegPay checkout URL or return checkout session
      if (opts.redirect !== false && typeof window !== 'undefined' && checkout.payUrl) {
        window.open(_config.apiBase + checkout.payUrl, '_blank', 'noopener,noreferrer');
      }
      return checkout;
    }).catch(function (err) {
      onError(err);
      throw err;
    });
  }

  function mountButton(selector, opts) {
    opts = opts || {};
    var el = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!el) throw new Error('PiPeg.mountButton: target element not found for ' + selector);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = opts.label || (opts.usdAmount ? ('Pay $' + Number(opts.usdAmount).toFixed(2) + ' with Pi') : 'Pay with Pi');
    btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:12px 20px;border:none;border-radius:14px;background:#0F6B70;color:#FFFFFF;font-family:system-ui,-apple-system,sans-serif;font-size:15px;font-weight:600;cursor:pointer;box-shadow:0 1px 2px rgba(15,23,42,0.08);';
    btn.addEventListener('click', function () {
      btn.disabled = true;
      var orig = btn.textContent;
      btn.textContent = 'Opening Pi Wallet...';
      Promise.resolve(pay(opts)).finally(function () {
        btn.disabled = false;
        btn.textContent = orig;
      });
    });
    el.innerHTML = '';
    el.appendChild(btn);
    return btn;
  }

  return {
    version: '1.0.0',
    init: init,
    pay: pay,
    mountButton: mountButton
  };
}));
`;
