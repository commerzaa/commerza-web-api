const M = require('module'), o = M._load
M._load = function (r, ...a) { if (r === 'express-rate-limit') return () => (q, s, n) => n(); return o.call(this, r, ...a) }
