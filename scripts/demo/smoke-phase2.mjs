// Smoke test HTTP en vivo (vía API Gateway) del flujo base de Fase 2:
// cuenta única, roles como arreglo, courierEnabled, solicitud/aprobación de COURIER,
// GET /couriers/me, PATCH /couriers/me/availability y alias temporal /api.
// Uso: node scripts/demo/smoke-phase2.mjs   (requiere docker compose up)
import { API, GATEWAY, check, finish, http, login, section } from './lib.mjs';

const PASS = 'Demo1234!';

section('Health');
const gw = await http('GET', '/health', { base: GATEWAY });
check('GET /health (gateway) 200', gw.status === 200, gw.body?.status);

section('Cuenta única y roles como arreglo');
const courier = await login('repartidor@aloe.ulima.edu.pe', PASS);
check('login repartidor 200; roles es arreglo', Array.isArray(courier.user.roles), courier.user.roles);
check('roles contiene STUDENT y COURIER (una sola cuenta)', ['STUDENT', 'COURIER'].every((r) => courier.user.roles.includes(r)));
check('courierEnabled = true', courier.user.courierEnabled === true);
const dup = await http('POST', '/auth/register', {
  body: { fullName: 'Duplicado', email: 'Repartidor@aloe.ulima.edu.pe', password: PASS },
});
check('registrar el mismo correo (otra capitalización) -> 409 EMAIL_ALREADY_REGISTERED', dup.status === 409 && dup.body.code === 'EMAIL_ALREADY_REGISTERED', dup.status);
const me = await http('GET', '/users/me', { token: courier.accessToken });
check('GET /api/v1/users/me 200 con roles[] y courierEnabled', me.status === 200 && Array.isArray(me.body.roles) && me.body.courierEnabled === true, me.body);

section('Solicitud y aprobación del rol COURIER (estudiante sin rol)');
const admin = await login('admin@ulima.edu.pe', 'Admin1234!');
// Reinicio reproducible: el estudiante de demo empieza sin COURIER.
const reset = await http('PATCH', '/users/usr-student-002/courier-role', { token: admin.accessToken, body: { enabled: false } });
check('reinicio: admin deshabilita COURIER de usr-student-002', reset.status === 200, reset.body.roles);

let student = await login('estudiante@aloe.ulima.edu.pe', PASS);
check('estudiante: roles = ["STUDENT"], courierEnabled = false', JSON.stringify(student.user.roles) === '["STUDENT"]' && student.user.courierEnabled === false, student.user.roles);
const forbidden = await http('GET', '/couriers/me', { token: student.accessToken });
check('estudiante sin rol: GET /couriers/me -> 403', forbidden.status === 403, forbidden.body?.code);

const req1 = await http('POST', '/users/me/courier-role-request', { token: student.accessToken });
check('POST /users/me/courier-role-request -> 202 PENDING', req1.status === 202 && req1.body.status === 'PENDING', req1.body);
const req2 = await http('POST', '/users/me/courier-role-request', { token: student.accessToken });
check('reenvío devuelve la misma solicitud (sin duplicados)', req2.status === 202 && req2.body.requestId === req1.body.requestId);

const pending = await http('GET', '/users/courier-role-requests?status=PENDING', { token: admin.accessToken });
check('admin lista solicitudes PENDING y encuentra la del estudiante', pending.status === 200 && pending.body.items.some((r) => r.id === req1.body.requestId));
const notAdmin = await http('GET', '/users/courier-role-requests', { token: student.accessToken });
check('no-admin no puede listar solicitudes -> 403', notAdmin.status === 403);

const approve = await http('PATCH', '/users/usr-student-002/courier-role', { token: admin.accessToken, body: { enabled: true } });
check('admin aprueba -> roles [STUDENT, COURIER], courierEnabled true', approve.status === 200 && approve.body.courierEnabled === true, approve.body.roles);
const after = await http('GET', '/users/courier-role-requests?status=APPROVED', { token: admin.accessToken });
check('la solicitud queda APPROVED', after.body.items.some((r) => r.id === req1.body.requestId));

const oldToken = await http('GET', '/couriers/me', { token: student.accessToken });
check('token anterior (sin COURIER en claims) sigue 403 hasta re-login', oldToken.status === 403);
student = await login('estudiante@aloe.ulima.edu.pe', PASS);
check('re-login: courierEnabled = true', student.user.courierEnabled === true, student.user.roles);

section('Perfil operativo y disponibilidad');
const cme = await http('GET', '/couriers/me', { token: student.accessToken });
check('GET /api/v1/couriers/me 200', cme.status === 200, { availability: cme.body.availability, enabled: cme.body.enabled });
const noConsent = await http('PATCH', '/couriers/me/availability', { token: student.accessToken, body: { availability: 'DISPONIBLE', locationConsent: false } });
check('DISPONIBLE sin consentimiento -> 400', noConsent.status === 400, noConsent.body?.code);
const on = await http('PATCH', '/couriers/me/availability', { token: student.accessToken, body: { availability: 'DISPONIBLE', locationConsent: true } });
check('PATCH /api/v1/couriers/me/availability DISPONIBLE -> 200', on.status === 200 && on.body.availability === 'DISPONIBLE', on.body);
const off = await http('PATCH', '/couriers/me/availability', { token: student.accessToken, body: { availability: 'NO_DISPONIBLE', locationConsent: false } });
check('NO_DISPONIBLE -> 200 (limpieza)', off.status === 200 && off.body.availability === 'NO_DISPONIBLE');

section('Contrato canónico /api/v1 y alias temporal /api');
const alias = await http('GET', '/couriers/me', { token: student.accessToken, base: `${GATEWAY}/api` });
check('GET /api/couriers/me (alias) responde igual que /api/v1', alias.status === 200 && alias.body.id === cme.body.id);
console.log(`  (canónico: ${API})`);

finish();
