// Express 4 n'attend pas les routes asynchrones : une promesse rejetée y devient un
// `unhandledRejection`, et server.js arrête alors tout le processus. Une seule route sans
// `asyncHandler` suffisait à couper le service pour tout le monde (F-5AF3FA). On le règle une
// fois ici, pour toutes les routes présentes et à venir : le rejet va au gestionnaire d'erreurs.
import Layer from 'express/lib/router/layer.js';

const suivre = (r, next) => { if (r && typeof r.then === 'function') r.then(null, (e) => next(e || new Error('Promesse rejetée sans raison'))); };

Layer.prototype.handle_request = function handle(req, res, next) {
  if (this.handle.length > 3) return next(); // gestionnaire d'erreurs
  try { suivre(this.handle(req, res, next), next); } catch (e) { next(e); }
};
Layer.prototype.handle_error = function handle(error, req, res, next) {
  if (this.handle.length !== 4) return next(error);
  try { suivre(this.handle(error, req, res, next), next); } catch (e) { next(e); }
};
