const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { lunesDeEstaSemana } = require('../utils/bloqueo');
const { enviarPushAUsuario } = require('../utils/push');

// Horario de atención: de lunes a sábado, de 07:30 a 17:30 (hora de Paraguay).
// Fuera de ese horario (y los domingos) no se aceptan pedidos nuevos. Los
// pedidos que ya estaban en curso (asignados, en camino, etc.) siguen su
// trámite normal — esto solo bloquea la creación de pedidos.
const HORA_APERTURA_MINUTOS = 7 * 60 + 30; // 07:30
const HORA_CIERRE_MINUTOS = 17 * 60 + 30; // 17:30

function horaActualEnParaguay() {
  const formateador = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Asuncion',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const partes = formateador.formatToParts(new Date());
  const hora = Number(partes.find(p => p.type === 'hour').value);
  const minuto = Number(partes.find(p => p.type === 'minute').value);
  return hora * 60 + minuto;
}

function esDomingoEnParaguay() {
  const dia = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Asuncion', weekday: 'short' }).format(new Date());
  return dia === 'Sun';
}

function dentroDelHorarioDeServicio() {
  if (esDomingoEnParaguay()) return false;
  const minutosActuales = horaActualEnParaguay();
  return minutosActuales >= HORA_APERTURA_MINUTOS && minutosActuales < HORA_CIERRE_MINUTOS;
}

// Interruptor del bloqueo de horario. Ahora viene ENCENDIDO por defecto. Para
// apagarlo (por ejemplo, para hacer pruebas a cualquier hora) alcanza con
// agregar HORARIO_ATENCION_ACTIVO=false en las variables de entorno de
// Render, sin volver a tocar este archivo.
function horarioDeAtencionActivo() {
  return process.env.HORARIO_ATENCION_ACTIVO !== 'false';
}

function calcularDetalleTarifa(distanciaKm) {
  const distancia = Number(distanciaKm);

  if (!Number.isFinite(distancia) || distancia <= 0) {
    throw new Error('La distancia debe ser un número mayor que cero');
  }

  let tarifaBase;
  let kmAdicionales = 0;
  let costoKmAdicionales = 0;

  if (distancia <= 5) tarifaBase = 20000;
  else if (distancia <= 7) tarifaBase = 25000;
  else if (distancia <= 10) tarifaBase = 30000;
  else if (distancia <= 13) tarifaBase = 40000;
  else {
    tarifaBase = 50000;
    kmAdicionales = Math.max(0, distancia - 16);
    costoKmAdicionales = Math.round(kmAdicionales * 4000);
  }

  return {
    distanciaKm: distancia,
    tarifaBase,
    kmAdicionales,
    costoKmAdicionales,
    tarifaServicio: tarifaBase + costoKmAdicionales
  };
}

// Distancia máxima (en km, por calle) entre el retiro y la entrega que se
// acepta. Más allá de esto queda fuera de la zona de servicio y el pedido se
// rechaza. El mismo número está en el frontend (DISTANCIA_MAXIMA_PEDIDO_KM)
// para avisarle al cliente antes de confirmar, pero el control de verdad es
// este: el frontend lo puede saltear.
const DISTANCIA_MAXIMA_PEDIDO_KM = 20;

// Radio máximo (en km) desde la ubicación del repartidor hasta el punto de
// retiro para que un pedido nuevo se le asigne automáticamente. Si no hay
// ningún repartidor aprobado, con GPS activo y sin bloqueo dentro de este
// radio, el pedido queda sin asignar y el administrador lo asigna a mano.
const RADIO_MAXIMO_ASIGNACION_KM = 8;

function distanciaEntrePuntosKm(lat1, lng1, lat2, lng2) {
  const radioTierraKm = 6371;
  const aRad = grados => grados * Math.PI / 180;
  const diferenciaLat = aRad(lat2 - lat1);
  const diferenciaLng = aRad(lng2 - lng1);
  const a = Math.sin(diferenciaLat / 2) ** 2 +
    Math.cos(aRad(lat1)) * Math.cos(aRad(lat2)) *
    Math.sin(diferenciaLng / 2) ** 2;

  return radioTierraKm * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// Recargo por zona céntrica de Ciudad del Este: la zona más comercial
// (cerca de Av. San Blas / Monseñor Rodríguez) tiene más tránsito y demora
// más, así que se cobra un extra fijo (una sola vez) cuando el punto de
// retiro O el de entrega cae dentro de este radio. Al cliente se le muestra
// ya sumado a la tarifa, sin detallarlo. Mismo punto que ya se usa
// para priorizar resultados de búsqueda de direcciones (ver lugares.js).
const CENTRO_CDE = { lat: -25.5097, lng: -54.6111 };
const RADIO_CENTRO_KM = 1;
const RECARGO_CENTRO = 5000;

function esRetiroEnElCentro(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return distanciaEntrePuntosKm(lat, lng, CENTRO_CDE.lat, CENTRO_CDE.lng) <= RADIO_CENTRO_KM;
}

// Comisión por armar una Compra por Encargo. Se deja en 0 mientras se está
// captando clientela; toda la estructura (columna comision_encargo, fila en
// el desglose, etc.) queda intacta para poder volver a cobrar un % más
// adelante sin tener que tocar nada más que este número.
const PORCENTAJE_COMISION_ENCARGO = 0;

// Promoción para clientes nuevos: descuento sobre el servicio (tarifa + recargo
// de centro, nunca sobre el monto de la compra de un encargo) en sus primeros
// pedidos. Aplica a clientes que nunca pidieron (o que solo pidieron con esta
// promo). El descuento lo absorbe JMMotocourier: tarifa_servicio y
// recargo_centro se guardan SIEMPRE completos (el repartidor cobra su 80%
// sobre eso) y el descuento queda aparte en descuento_promo; "monto" es lo que
// paga el cliente ya con el descuento.
const PROMO_PORCENTAJE = 50;
const PROMO_SERVICIOS_CON_DESCUENTO = 2;
// Último día de la promo (inclusive, hora de Paraguay). Se puede cambiar sin
// tocar el código con la variable PROMO_PRIMEROS_HASTA (AAAA-MM-DD) en Render.
const PROMO_HASTA = process.env.PROMO_PRIMEROS_HASTA || '2026-12-05';

function fechaActualEnParaguay() {
  // 'en-CA' da el formato AAAA-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Asuncion',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function promoVigente() {
  return fechaActualEnParaguay() <= PROMO_HASTA;
}

// Cuántos servicios con descuento le quedan a un cliente. Los pedidos
// cancelados no cuentan (ni como pedido anterior ni como descuento usado).
async function estadoPromoCliente(conn, clienteId) {
  const sinPromo = { activa: promoVigente(), restantes: 0, porcentaje: PROMO_PORCENTAJE, hasta: PROMO_HASTA };
  if (!sinPromo.activa || !clienteId) return sinPromo;

  const [usuarios] = await conn.query('SELECT rol FROM usuarios WHERE id = ?', [clienteId]);
  if (usuarios.length === 0 || usuarios[0].rol !== 'cliente') return sinPromo;

  const [filas] = await conn.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN descuento_promo > 0 THEN 1 ELSE 0 END), 0) AS con_promo
     FROM pedidos
     WHERE cliente_id = ? AND estado != 'cancelado'`,
    [clienteId]
  );
  const total = Number(filas[0].total || 0);
  const conPromo = Number(filas[0].con_promo || 0);

  // Si ya hizo algún pedido sin descuento, no es un cliente nuevo.
  if (total !== conPromo) return sinPromo;

  return { ...sinPromo, restantes: Math.max(0, PROMO_SERVICIOS_CON_DESCUENTO - conPromo) };
}

// GET /api/pedidos
router.get('/', async (req, res) => {
  try {
    const conn = await pool.getConnection();
    const [pedidos] = await conn.query(
      `SELECT p.*, uc.nombre AS cliente_nombre, uc.telefono AS cliente_telefono,
              TIMESTAMPDIFF(SECOND, p.asignado_en, NOW()) AS segundos_desde_asignacion
       FROM pedidos p
       LEFT JOIN usuarios uc ON p.cliente_id = uc.id`
    );
    conn.release();
    res.json(pedidos);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/pedidos/promo?cliente_id=ID
// Para que la app muestre el cartel y el precio con descuento.
router.get('/promo', async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    const estado = await estadoPromoCliente(conn, Number(req.query.cliente_id));
    res.json(estado);
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// GET /api/pedidos/historial
router.get('/historial', async (req, res) => {
  let conn;

  try {
    const { estado, fecha_desde, fecha_hasta, cliente_id, repartidor_id } = req.query;

    const condiciones = [];
    const valores = [];

    if (estado) {
      condiciones.push('estado = ?');
      valores.push(estado);
    } else {
      condiciones.push("estado IN ('entregado', 'cancelado')");
    }

    if (fecha_desde) {
      condiciones.push('fecha_creacion >= ?');
      valores.push(`${fecha_desde} 00:00:00`);
    }

    if (fecha_hasta) {
      condiciones.push('fecha_creacion <= ?');
      valores.push(`${fecha_hasta} 23:59:59`);
    }

    if (cliente_id) {
      condiciones.push('cliente_id = ?');
      valores.push(cliente_id);
    }

    if (repartidor_id) {
      condiciones.push('repartidor_id = ?');
      valores.push(repartidor_id);
    }

    const whereClause = condiciones.length > 0 ? `WHERE ${condiciones.join(' AND ')}` : '';

    conn = await pool.getConnection();
    const [pedidos] = await conn.query(
      `SELECT p.*, uc.nombre AS cliente_nombre, uc.telefono AS cliente_telefono
       FROM pedidos p
       LEFT JOIN usuarios uc ON p.cliente_id = uc.id
       ${whereClause} ORDER BY p.fecha_creacion DESC`,
      valores
    );

    res.json(pedidos);
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// GET /api/pedidos/financiero - Cuánto cobró realmente JMMotocourier (su
// propia tarifa de servicio, NO el monto_compra que es plata de paso del
// vendedor), agrupado por forma de pago, más el historial de pedidos que
// componen cada total. Solo cuenta pedidos "entregado": es plata que ya se
// cobró de verdad, no la que todavía está en camino.
router.get('/financiero', async (req, res) => {
  let conn;
  try {
    const { fecha_desde, fecha_hasta } = req.query;

    const condiciones = ["p.estado = 'entregado'"];
    const valores = [];

    if (fecha_desde) {
      condiciones.push('p.fecha_creacion >= ?');
      valores.push(`${fecha_desde} 00:00:00`);
    }
    if (fecha_hasta) {
      condiciones.push('p.fecha_creacion <= ?');
      valores.push(`${fecha_hasta} 23:59:59`);
    }

    conn = await pool.getConnection();
    const [pedidos] = await conn.query(
      `SELECT p.id, p.fecha_creacion, p.tipo, p.tarifa_servicio, p.recargo_centro, p.comision_encargo,
              p.descuento_promo, p.pago_servicio_retiro, p.tipo_pago, p.forma_pago_servicio, p.repartidor_id,
              uc.nombre AS cliente_nombre
       FROM pedidos p
       LEFT JOIN usuarios uc ON p.cliente_id = uc.id
       WHERE ${condiciones.join(' AND ')}
       ORDER BY p.fecha_creacion DESC`,
      valores
    );

    const METODOS_VALIDOS = ['efectivo', 'transferencia', 'qr', 'app'];
    const totalesPorMetodo = { efectivo: 0, transferencia: 0, qr: 0, app: 0, sin_definir: 0 };

    const historial = pedidos.map(pedido => {
      // Lo que se cobró de verdad por el servicio: la promo ya viene descontada.
      const montoServicio = Number(pedido.tarifa_servicio || 0)
        + Number(pedido.recargo_centro || 0)
        + Number(pedido.comision_encargo || 0)
        - Number(pedido.descuento_promo || 0);

      // La tarifa de JMMotocourier la cobra el repartidor al vendedor (al
      // retirar, si tildó esa opción) o al destinatario (al entregar). Hay
      // que fijarse en el campo correcto según cuál de los dos pasó.
      let metodoPago = pedido.pago_servicio_retiro ? pedido.forma_pago_servicio : pedido.tipo_pago;
      if (!METODOS_VALIDOS.includes(metodoPago)) metodoPago = 'sin_definir';

      totalesPorMetodo[metodoPago] += montoServicio;

      return {
        id: pedido.id,
        fecha_creacion: pedido.fecha_creacion,
        tipo: pedido.tipo,
        monto_servicio: montoServicio,
        metodo_pago: metodoPago,
        cliente_nombre: pedido.cliente_nombre,
        repartidor_id: pedido.repartidor_id
      };
    });

    const totalGeneral = Object.values(totalesPorMetodo).reduce((suma, valor) => suma + valor, 0);

    res.json({ totalGeneral, totalesPorMetodo, historial });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// Tiempo que tiene el repartidor para aceptar un pedido que se le asignó solo.
// Si no lo acepta a tiempo (o lo rechaza), el pedido pasa al siguiente repartidor.
const SEGUNDOS_PARA_ACEPTAR = 120;
// Se prefiere a quien reportó su ubicación hace menos de 5 minutos; solo si no
// hay ninguno así de reciente se usa a quien reportó hace más (hasta 2 horas).
const SEGUNDOS_UBICACION_FRESCA = 300;
// Si un pedido sigue sin repartidor pasado este tiempo, se le avisa al administrador.
const SEGUNDOS_AVISO_ADMIN_SIN_REPARTIDOR = 180;

// Asigna automáticamente el repartidor aprobado y con GPS activo más cercano al retiro.
// Se usa al crear el pedido y también en la revisión periódica de pedidos pendientes.
// "descartados" son los ids (separados por coma) de repartidores que ya rechazaron
// o dejaron vencer este pedido. Devuelve el repartidor asignado o null.
async function asignarRepartidorAutomatico(conn, pedidoId, origenLat, origenLng, descartados = '') {
    const MAX_PEDIDOS_ACTIVOS_POR_REPARTIDOR = 3;
    // Solo cuenta como disponible quien mandó su ubicación en las últimas 2 horas:
    // si cerró la app, el GPS queda marcado como activo pero sin actualizarse.
    const MAX_SEGUNDOS_UBICACION_VIGENTE = 7200; // 2 horas: tolera pantalla bloqueada mientras maneja

    const [repartidoresDisponibles] = await conn.query(
      `SELECT r.id, r.usuario_id, r.ubicacion_lat, r.ubicacion_lng,
              TIMESTAMPDIFF(SECOND, r.ubicacion_actualizada, NOW()) AS segundos_ubicacion
       FROM repartidores r
       WHERE r.estado_aprobacion = 'aprobado'
         AND r.bloqueado_admin = 0
         AND r.gps_activo = TRUE
         AND r.ubicacion_actualizada IS NOT NULL
         AND TIMESTAMPDIFF(SECOND, r.ubicacion_actualizada, NOW()) <= ?
         AND FIND_IN_SET(r.id, ?) = 0
         AND r.ubicacion_lat IS NOT NULL
         AND r.ubicacion_lng IS NOT NULL
         AND (
           SELECT COUNT(*) FROM pedidos p
           WHERE p.repartidor_id = r.id
             AND p.estado IN ('asignado', 'en_retiro', 'en_camino')
         ) < ?
         AND NOT EXISTS (
           SELECT 1 FROM liquidaciones l
           WHERE l.repartidor_id = r.id
             AND l.direccion_pago = 'repartidor_paga'
             AND l.estado != 'pagado'
             AND l.fecha_fin < ?
         )`,
      [MAX_SEGUNDOS_UBICACION_VIGENTE, descartados || '', MAX_PEDIDOS_ACTIVOS_POR_REPARTIDOR, lunesDeEstaSemana()]
    );

    let repartidorAsignado = null;

    if (Number.isFinite(origenLat) && Number.isFinite(origenLng) && repartidoresDisponibles.length > 0) {
      // Solo se asignan automáticamente los repartidores que están dentro
      // del radio de retiro permitido. Los que están más lejos no reciben
      // este pedido (aunque estén disponibles).
      const enRadio = repartidoresDisponibles
        .map(repartidor => ({
          ...repartidor,
          distanciaKm: distanciaEntrePuntosKm(
            origenLat,
            origenLng,
            Number(repartidor.ubicacion_lat),
            Number(repartidor.ubicacion_lng)
          )
        }))
        .filter(repartidor => repartidor.distanciaKm <= RADIO_MAXIMO_ASIGNACION_KM)
        .sort((a, b) => a.distanciaKm - b.distanciaKm);

      // Primero el más cercano entre los de ubicación reciente; si no hay,
      // el más cercano entre los demás.
      const conUbicacionFresca = enRadio.filter(r => Number(r.segundos_ubicacion) <= SEGUNDOS_UBICACION_FRESCA);
      repartidorAsignado = conUbicacionFresca[0] || enRadio[0] || null;

      // Puede que haya repartidores disponibles pero que ninguno esté dentro
      // del radio permitido: en ese caso el pedido queda sin asignar, igual
      // que cuando no hay repartidores disponibles.
      if (repartidorAsignado) {
        // La condición evita pisar un pedido que mientras tanto se canceló o
        // que el administrador ya asignó a mano. El pedido queda "asignado" pero
        // sin aceptar (aceptado_en vacío) hasta que el repartidor lo acepte.
        const [actualizacion] = await conn.query(
          "UPDATE pedidos SET repartidor_id = ?, estado = 'asignado', asignado_en = NOW(), aceptado_en = NULL WHERE id = ? AND estado = 'pendiente' AND repartidor_id IS NULL",
          [repartidorAsignado.id, pedidoId]
        );
        if (actualizacion.affectedRows === 0) return null;

        // No se espera la respuesta del push para no demorarle la
        // confirmación del pedido al cliente que lo está creando.
        enviarPushAUsuario(repartidorAsignado.usuario_id, {
          titulo: 'JMMotocourier',
          cuerpo: `¡Pedido nuevo #${pedidoId}! Abrí la app y aceptalo en los próximos 2 minutos.`,
          pedidoId: pedidoId
        }).catch(error => console.error('Error al enviar push de asignación automática:', error.message));
      }
    }

  return repartidorAsignado;
}

// Devuelve el pedido a "pendiente" cuando el repartidor lo rechazó o no lo
// aceptó a tiempo, y anota su id para no volver a ofrecérselo. Devuelve true
// si efectivamente lo liberó (false si ya lo había aceptado o cambió de estado).
async function liberarPedidoNoAceptado(conn, pedidoId, repartidorId) {
  const [resultado] = await conn.query(
    `UPDATE pedidos
     SET estado = 'pendiente', repartidor_id = NULL, asignado_en = NULL, aceptado_en = NULL,
         repartidores_descartados = CONCAT_WS(',', NULLIF(repartidores_descartados, ''), ?)
     WHERE id = ? AND estado = 'asignado' AND repartidor_id = ? AND aceptado_en IS NULL`,
    [String(repartidorId), pedidoId, repartidorId]
  );
  return resultado.affectedRows > 0;
}

async function avisarAAdministradores(conn, cuerpo, pedidoId) {
  const [administradores] = await conn.query("SELECT id FROM usuarios WHERE rol = 'admin'");
  administradores.forEach(admin => {
    enviarPushAUsuario(admin.id, { titulo: 'JMMotocourier', cuerpo, pedidoId: Number(pedidoId) })
      .catch(error => console.error('Error al avisar al administrador:', error.message));
  });
}

// Revisión periódica (cada 30 segundos):
//  1) los pedidos asignados que el repartidor no aceptó a tiempo pasan al siguiente;
//  2) los pedidos que quedaron pendientes se asignan apenas aparece un repartidor
//     disponible cerca, y si siguen sin repartidor se le avisa al administrador.
// Solo se miran los pedidos de las últimas 3 horas y dentro del horario de
// servicio (si el control de horario está activo), para no asignarle de golpe
// un pedido viejo y olvidado a alguien.
const MAX_SEGUNDOS_PEDIDO_PENDIENTE = 3 * 60 * 60;
let revisandoPendientes = false;

async function reasignarPedidosPendientes() {
  if (revisandoPendientes) return;
  revisandoPendientes = true;
  let conn;
  try {
    conn = await pool.getConnection();

    // 1) Pedidos que no se aceptaron a tiempo.
    const [vencidos] = await conn.query(
      `SELECT p.id, p.repartidor_id, r.usuario_id
       FROM pedidos p
       LEFT JOIN repartidores r ON r.id = p.repartidor_id
       WHERE p.estado = 'asignado' AND p.aceptado_en IS NULL AND p.asignado_en IS NOT NULL
         AND TIMESTAMPDIFF(SECOND, p.asignado_en, NOW()) > ?`,
      [SEGUNDOS_PARA_ACEPTAR]
    );
    for (const pedido of vencidos) {
      if (!(await liberarPedidoNoAceptado(conn, pedido.id, pedido.repartidor_id))) continue;
      console.log(`⏱️ Pedido #${pedido.id}: el repartidor ${pedido.repartidor_id} no lo aceptó a tiempo`);
      if (pedido.usuario_id) {
        enviarPushAUsuario(pedido.usuario_id, {
          titulo: 'JMMotocourier',
          cuerpo: `El pedido #${pedido.id} pasó a otro repartidor porque no lo aceptaste a tiempo.`,
          pedidoId: pedido.id
        }).catch(error => console.error('Error al avisar el vencimiento al repartidor:', error.message));
      }
    }

    // Respeta el mismo interruptor que el bloqueo de horario al crear pedidos
    // (HORARIO_ATENCION_ACTIVO): mientras esté apagado, revisa a cualquier hora.
    if (horarioDeAtencionActivo() && !dentroDelHorarioDeServicio()) return;

    // 2) Pedidos pendientes sin repartidor.
    const [pendientes] = await conn.query(
      `SELECT id, origen_lat, origen_lng, repartidores_descartados, aviso_admin_pendiente,
              TIMESTAMPDIFF(SECOND, fecha_creacion, NOW()) AS segundos_esperando
       FROM pedidos
       WHERE estado = 'pendiente' AND repartidor_id IS NULL
         AND TIMESTAMPDIFF(SECOND, fecha_creacion, NOW()) <= ?
       ORDER BY fecha_creacion ASC`,
      [MAX_SEGUNDOS_PEDIDO_PENDIENTE]
    );

    for (const pedido of pendientes) {
      const repartidor = await asignarRepartidorAutomatico(
        conn, pedido.id, Number(pedido.origen_lat), Number(pedido.origen_lng), pedido.repartidores_descartados
      );
      if (repartidor) {
        console.log(`🔁 Pedido #${pedido.id} pendiente ofrecido al repartidor ${repartidor.id}`);
        continue;
      }

      // Si todos los disponibles ya lo rechazaron o lo dejaron vencer, tras unos
      // minutos se vuelve a empezar la ronda desde cero.
      if (pedido.repartidores_descartados && Number(pedido.segundos_esperando) >= 300) {
        await conn.query("UPDATE pedidos SET repartidores_descartados = NULL WHERE id = ? AND estado = 'pendiente'", [pedido.id]);
      }

      if (!pedido.aviso_admin_pendiente && Number(pedido.segundos_esperando) >= SEGUNDOS_AVISO_ADMIN_SIN_REPARTIDOR) {
        await conn.query('UPDATE pedidos SET aviso_admin_pendiente = 1 WHERE id = ?', [pedido.id]);
        await avisarAAdministradores(conn, `El pedido #${pedido.id} sigue sin repartidor. Asignalo a mano desde Admin.`, pedido.id);
      }
    }
  } catch (error) {
    console.error('Error al revisar pedidos pendientes:', error.message);
  } finally {
    if (conn) conn.release();
    revisandoPendientes = false;
  }
}

// POST /api/pedidos
router.post('/', async (req, res) => {
  let conn;

  try {
    // Se valida el horario ANTES que cualquier otra cosa: no tiene sentido
    // seguir calculando tarifas si de entrada no se va a aceptar el pedido.
    // Si HORARIO_ATENCION_ACTIVO está en "false" en Render, este
    // bloqueo queda desactivado (para poder probar a cualquier hora).
    if (horarioDeAtencionActivo() && !dentroDelHorarioDeServicio()) {
      return res.status(403).json({
        error: 'Fuera de horario de atención: recibimos pedidos de lunes a sábado, de 07:30 a 17:30 hs.'
      });
    }

    const {
      cliente_id, tipo, origen_direccion, destino_direccion,
      origen_nombre, destino_nombre, // Se agregan nombres/referencias comerciales opcionales
      distancia_km, monto_compra,
      origen_lat, origen_lng, destino_lat, destino_lng,
      telefono_destinatario, pago_servicio_retiro
    } = req.body;

    // El vendedor tilda esto cuando ya arregla el pago del servicio
    // directo con el repartidor al momento del retiro (por ejemplo, en
    // mano), y por lo tanto el repartidor NO debe cobrarle esa parte al
    // destinatario cuando entrega. La forma de pago de ese cobro la carga
    // el repartidor recién al marcar "Paquete retirado" (ver PUT /:id).
    const pagoServicioRetiro = pago_servicio_retiro === true || pago_servicio_retiro === 'true';

    // Teléfono opcional de quien recibe el pedido (lo carga el vendedor a
    // partir del contacto que le pasó su propio cliente), para que el
    // repartidor pueda llamarlo con un toque si no encuentra la dirección.
    const telefonoDestinatario = String(telefono_destinatario || '').replace(/\D/g, '').slice(0, 20) || null;

    if (!['delivery', 'retiro', 'encargo'].includes(tipo)) {
      return res.status(400).json({ error: 'Tipo de servicio inválido' });
    }

    const detalleTarifa = calcularDetalleTarifa(distancia_km);
    const montoCompra = tipo === 'encargo' ? Math.round(Number(monto_compra) || 0) : 0;
    const origenLat = Number(origen_lat);
    const origenLng = Number(origen_lng);
    const destinoLat = Number(destino_lat);
    const destinoLng = Number(destino_lng);

    if (![origenLat, origenLng, destinoLat, destinoLng].every(Number.isFinite)) {
      return res.status(400).json({ error: 'Marcá el punto de retiro y el punto de entrega en el mapa' });
    }

    // Zona de servicio: se controla la distancia que informó el cliente y
    // también la distancia en línea recta entre los dos puntos (que sale de
    // las coordenadas y no se puede falsear sin cambiar el destino). La
    // distancia por calle nunca es menor que la recta, así que si la recta ya
    // pasa el máximo, el pedido está fuera de zona sí o sí.
    const distanciaRectaKm = distanciaEntrePuntosKm(origenLat, origenLng, destinoLat, destinoLng);
    if (detalleTarifa.distanciaKm > DISTANCIA_MAXIMA_PEDIDO_KM || distanciaRectaKm > DISTANCIA_MAXIMA_PEDIDO_KM) {
      return res.status(400).json({
        error: `Ese destino queda fuera de nuestra zona de servicio: el máximo es de ${DISTANCIA_MAXIMA_PEDIDO_KM} km entre el retiro y la entrega.`
      });
    }
    // Si dicen una distancia mucho menor que la real entre los puntos
    // marcados (para pagar menos tarifa), no coincide: se rechaza. La
    // distancia que manda la app va redondeada al km, de ahí el margen.
    if (detalleTarifa.distanciaKm < distanciaRectaKm * 0.9 - 1) {
      return res.status(400).json({
        error: 'La distancia no coincide con los puntos marcados en el mapa. Volvé a marcar el retiro y la entrega.'
      });
    }

    if (tipo === 'encargo' && montoCompra <= 0) {
      return res.status(400).json({ error: 'El monto de compra es obligatorio para un encargo' });
    }

    const comisionEncargo = tipo === 'encargo' ? Math.round(montoCompra * PORCENTAJE_COMISION_ENCARGO) : 0;
    const recargoCentro = (esRetiroEnElCentro(origenLat, origenLng) || esRetiroEnElCentro(destinoLat, destinoLng)) ? RECARGO_CENTRO : 0;
    const montoTotal = detalleTarifa.tarifaServicio + montoCompra + comisionEncargo + recargoCentro;

    conn = await pool.getConnection();

    // Doble toque en "Confirmar pedido": si el mismo cliente ya mandó un pedido
    // idéntico (mismos puntos de retiro y entrega) hace menos de 30 segundos y
    // sigue vigente, no se crea otro: se devuelve el que ya existe.
    const [pedidosIguales] = await conn.query(
      `SELECT id, monto, repartidor_id FROM pedidos
       WHERE cliente_id = ? AND estado != 'cancelado'
         AND ABS(origen_lat - ?) < 0.00001 AND ABS(origen_lng - ?) < 0.00001
         AND ABS(destino_lat - ?) < 0.00001 AND ABS(destino_lng - ?) < 0.00001
         AND TIMESTAMPDIFF(SECOND, fecha_creacion, NOW()) <= 30
       ORDER BY id DESC LIMIT 1`,
      [cliente_id, origenLat, origenLng, destinoLat, destinoLng]
    );
    if (pedidosIguales.length > 0) {
      return res.json({
        id: pedidosIguales[0].id,
        monto_total: Number(pedidosIguales[0].monto),
        repartidor_id: pedidosIguales[0].repartidor_id,
        duplicado: true
      });
    }

    // Promo de clientes nuevos: el descuento se calcula acá (el servidor manda,
    // el frontend solo lo muestra). tarifa_servicio y recargo_centro quedan
    // completos para las liquidaciones; el cliente paga montoACobrar.
    const estadoPromo = await estadoPromoCliente(conn, Number(cliente_id));
    const descuentoPromo = estadoPromo.restantes > 0
      ? Math.round((detalleTarifa.tarifaServicio + recargoCentro) * PROMO_PORCENTAJE / 100)
      : 0;
    const montoACobrar = montoTotal - descuentoPromo;

    // Guardamos las direcciones completas con el nombre del negocio si fue ingresado
    const dirOrigenFinal = origen_nombre ? `${origen_nombre} (${origen_direccion || ''})` : origen_direccion;
    const dirDestinoFinal = destino_nombre ? `${destino_nombre} (${destino_direccion || ''})` : destino_direccion;

    const [result] = await conn.query(
      `INSERT INTO pedidos (
        cliente_id, tipo, origen_direccion, destino_direccion,
        origen_lat, origen_lng, destino_lat, destino_lng, monto, tipo_pago,
        distancia_km, tarifa_base, km_adicionales, costo_km_adicionales,
        monto_compra, comision_encargo, tarifa_servicio, estado, telefono_destinatario,
        recargo_centro, pago_servicio_retiro, descuento_promo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cliente_id, tipo, dirOrigenFinal, dirDestinoFinal,
        origenLat, origenLng, destinoLat, destinoLng, montoACobrar, 'pendiente',
        detalleTarifa.distanciaKm, detalleTarifa.tarifaBase, detalleTarifa.kmAdicionales,
        detalleTarifa.costoKmAdicionales, montoCompra, comisionEncargo,
        detalleTarifa.tarifaServicio, 'pendiente', telefonoDestinatario,
        recargoCentro, pagoServicioRetiro, descuentoPromo
      ]
    );

    const repartidorAsignado = await asignarRepartidorAutomatico(conn, result.insertId, origenLat, origenLng);

    res.json({
      id: result.insertId,
      monto_total: montoACobrar,
      descuento_promo: descuentoPromo,
      ...detalleTarifa,
      montoCompra,
      comisionEncargo,
      recargoCentro,
      pagoServicioRetiro,
      repartidor_id: repartidorAsignado?.id || null,
      distancia_repartidor_km: repartidorAsignado ? Number(repartidorAsignado.distanciaKm.toFixed(2)) : null
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/pedidos/:id/aceptar
// El repartidor acepta el pedido que se le asignó. Hasta ese momento el pedido
// está "asignado" pero a prueba: si no lo acepta a tiempo pasa a otro repartidor.
router.put('/:id/aceptar', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const repartidorId = Number(req.body.repartidor_id);
    conn = await pool.getConnection();

    const [actualizacion] = await conn.query(
      "UPDATE pedidos SET aceptado_en = NOW() WHERE id = ? AND repartidor_id = ? AND estado = 'asignado' AND aceptado_en IS NULL",
      [id, repartidorId]
    );

    if (actualizacion.affectedRows === 0) {
      // Si ya lo había aceptado (doble toque), se responde que está bien.
      const [[pedido]] = await conn.query('SELECT repartidor_id, estado, aceptado_en FROM pedidos WHERE id = ?', [id]);
      if (pedido && Number(pedido.repartidor_id) === repartidorId && pedido.aceptado_en) {
        return res.json({ success: true, message: 'Pedido ya aceptado' });
      }
      return res.status(409).json({ error: 'Este pedido ya no está disponible: pasó a otro repartidor o fue cancelado.' });
    }

    const [[pedidoAceptado]] = await conn.query('SELECT cliente_id FROM pedidos WHERE id = ?', [id]);
    if (pedidoAceptado) {
      enviarPushAUsuario(pedidoAceptado.cliente_id, {
        titulo: 'JMMotocourier',
        cuerpo: `¡Un repartidor aceptó tu pedido #${id}!`,
        pedidoId: Number(id)
      }).catch(error => console.error('Error al avisar al cliente de la aceptación:', error.message));
    }

    res.json({ success: true, message: 'Pedido aceptado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/pedidos/:id/rechazar
// El repartidor no puede tomar el pedido: vuelve a pendiente y se le ofrece al siguiente.
router.put('/:id/rechazar', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const repartidorId = Number(req.body.repartidor_id);
    conn = await pool.getConnection();

    if (!(await liberarPedidoNoAceptado(conn, id, repartidorId))) {
      return res.status(409).json({ error: 'Este pedido ya no se puede rechazar: ya lo aceptaste o pasó a otro repartidor.' });
    }

    // Se le ofrece enseguida al siguiente, sin esperar la revisión de 30 segundos.
    reasignarPedidosPendientes().catch(error => console.error('Error al reofrecer el pedido:', error.message));

    res.json({ success: true, message: 'Pedido rechazado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/pedidos/:id/cancelar
// El cliente cancela su propio pedido mientras el repartidor todavía no salió
// hacia el retiro (pendiente o asignado). Después de eso tiene que hablar con
// el repartidor por el chat, o con el administrador.
router.put('/:id/cancelar', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const clienteId = Number(req.body.cliente_id);

    conn = await pool.getConnection();

    const [[pedido]] = await conn.query(
      'SELECT cliente_id, estado, repartidor_id FROM pedidos WHERE id = ?',
      [id]
    );
    if (!pedido) {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    if (!Number.isFinite(clienteId) || Number(pedido.cliente_id) !== clienteId) {
      return res.status(403).json({ error: 'Solo podés cancelar tus propios pedidos.' });
    }
    if (!['pendiente', 'asignado'].includes(pedido.estado)) {
      const motivo = pedido.estado === 'cancelado'
        ? 'Este pedido ya fue cancelado.'
        : 'El repartidor ya salió hacia el retiro, así que no se puede cancelar desde la app. Escribile por el chat o contactanos por WhatsApp.';
      return res.status(400).json({ error: motivo });
    }

    // La condición del estado evita cancelar si el repartidor justo avanzó el pedido.
    const [actualizacion] = await conn.query(
      "UPDATE pedidos SET estado = 'cancelado', cancelado_por = 'cliente', fecha_cancelacion = NOW() WHERE id = ? AND estado IN ('pendiente', 'asignado')",
      [id]
    );
    if (actualizacion.affectedRows === 0) {
      return res.status(409).json({ error: 'El pedido cambió de estado y ya no se puede cancelar desde la app. Escribile al repartidor por el chat.' });
    }

    if (pedido.repartidor_id) {
      const [[repartidorInfo]] = await conn.query('SELECT usuario_id FROM repartidores WHERE id = ?', [pedido.repartidor_id]);
      if (repartidorInfo) {
        enviarPushAUsuario(repartidorInfo.usuario_id, {
          titulo: 'JMMotocourier',
          cuerpo: `El cliente canceló el pedido #${id}. Ya no tenés que ir.`,
          pedidoId: Number(id)
        }).catch(error => console.error('Error al avisar la cancelación al repartidor:', error.message));
      }
    }

    // Aviso a los administradores: sin esto, un pedido ya asignado que el
    // cliente cancela desaparece del panel sin que nadie se entere.
    try {
      const [[cliente]] = await conn.query('SELECT nombre FROM usuarios WHERE id = ?', [clienteId]);
      const quien = (cliente && cliente.nombre) ? cliente.nombre : `Cliente #${clienteId}`;
      const detalle = pedido.repartidor_id ? ' (ya estaba asignado a un repartidor)' : '';
      await avisarAAdministradores(conn, `${quien} canceló el pedido #${id}${detalle}.`, id);
    } catch (error) {
      console.error('Error al preparar el aviso de cancelación al administrador:', error.message);
    }

    res.json({ success: true, message: 'Pedido cancelado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/pedidos/:id
router.put('/:id', async (req, res) => {
  let conn;

  try {
    const { id } = req.params;
    const { estado, repartidor_id, tipo_pago, forma_pago_servicio } = req.body;

    if (!['pendiente', 'asignado', 'en_retiro', 'en_camino', 'entregado', 'cancelado'].includes(estado)) {
      return res.status(400).json({ error: 'Estado de pedido inválido' });
    }

    conn = await pool.getConnection();

    if (tipo_pago !== undefined && !['efectivo', 'transferencia', 'qr', 'app', 'pendiente'].includes(tipo_pago)) {
      return res.status(400).json({ error: 'Forma de pago inválida' });
    }

    if (forma_pago_servicio !== undefined && forma_pago_servicio !== null && forma_pago_servicio !== '' &&
        !['efectivo', 'transferencia', 'qr'].includes(forma_pago_servicio)) {
      return res.status(400).json({ error: 'Forma de pago del servicio inválida' });
    }

    const tieneRepartidor = repartidor_id !== undefined && repartidor_id !== null && repartidor_id !== '';
    const tienePago = tipo_pago !== undefined && tipo_pago !== null && tipo_pago !== '';
    const tieneFormaPagoServicio = forma_pago_servicio !== undefined && forma_pago_servicio !== null && forma_pago_servicio !== '';

    // Se arma el UPDATE con solo los campos que vinieron, en vez de un
    // if/else por cada combinación posible (con 3 campos opcionales ya
    // serían 8 casos): más fácil de leer y de sumarle un campo más adelante.
    // Un pedido solo se le puede asignar a un repartidor que esté aprobado y
    // con el GPS activo (igual que la asignación automática). Si el pedido ya
    // tenía a ese mismo repartidor, se deja guardar el cambio de estado.
    let cambiaRepartidor = false;
    if (tieneRepartidor) {
      const [[pedidoActual]] = await conn.query('SELECT repartidor_id FROM pedidos WHERE id = ?', [id]);
      if (!pedidoActual) {
        return res.status(404).json({ error: 'Pedido no encontrado' });
      }

      if (Number(pedidoActual.repartidor_id) !== Number(repartidor_id)) {
        cambiaRepartidor = true;
        const [[destino]] = await conn.query(
          `SELECT estado_aprobacion, gps_activo, bloqueado_admin,
                  TIMESTAMPDIFF(SECOND, ubicacion_actualizada, NOW()) AS segundos_desde_ubicacion
           FROM repartidores WHERE id = ?`,
          [repartidor_id]
        );
        if (!destino || destino.estado_aprobacion !== 'aprobado') {
          return res.status(400).json({ error: 'Ese repartidor no existe o no está aprobado.' });
        }
        if (Number(destino.bloqueado_admin) === 1) {
          return res.status(400).json({ error: 'Ese repartidor está bloqueado. Desbloquealo desde Repartidores para asignarle pedidos.' });
        }
        const ubicacionVigente = destino.segundos_desde_ubicacion !== null && Number(destino.segundos_desde_ubicacion) <= 7200;
        if (!destino.gps_activo || !ubicacionVigente) {
          return res.status(400).json({ error: 'No se puede asignar: ese repartidor no tiene el GPS activo (no envía su ubicación hace más de 2 horas).' });
        }
      }
    }

    const camposActualizar = ['estado = ?'];
    // Se deja constancia de quién canceló y cuándo (COALESCE conserva el dato
    // original si el pedido ya estaba cancelado); si se reactiva, se borra.
    if (estado === 'cancelado') {
      camposActualizar.push("cancelado_por = COALESCE(cancelado_por, 'admin')", 'fecha_cancelacion = COALESCE(fecha_cancelacion, NOW())');
    } else {
      camposActualizar.push('cancelado_por = NULL', 'fecha_cancelacion = NULL');
    }
    // Asignación manual del administrador: el repartidor no tiene que aceptarla.
    // Si el repartidor sigue su viaje, queda aceptado de hecho. Si el pedido
    // vuelve a pendiente, se limpia todo lo de la asignación.
    if (cambiaRepartidor && estado === 'asignado') {
      camposActualizar.push('asignado_en = NOW()', 'aceptado_en = NOW()');
    } else if (['en_retiro', 'en_camino', 'entregado'].includes(estado)) {
      camposActualizar.push('aceptado_en = COALESCE(aceptado_en, NOW())');
    } else if (estado === 'pendiente') {
      camposActualizar.push('asignado_en = NULL', 'aceptado_en = NULL');
    }
    const valoresActualizar = [estado];

    if (tieneRepartidor) {
      camposActualizar.push('repartidor_id = ?');
      valoresActualizar.push(repartidor_id);
    }
    if (tienePago) {
      camposActualizar.push('tipo_pago = ?');
      valoresActualizar.push(tipo_pago);
    }
    if (tieneFormaPagoServicio) {
      camposActualizar.push('forma_pago_servicio = ?');
      valoresActualizar.push(forma_pago_servicio);
    }

    valoresActualizar.push(id);
    await conn.query(`UPDATE pedidos SET ${camposActualizar.join(', ')} WHERE id = ?`, valoresActualizar);

    if (repartidor_id && estado === 'asignado') {
      console.log(`🔔 NOTIFICACIÓN: Pedido #${id} asignado a repartidor ${repartidor_id}`);

      // Asignación manual desde el panel del administrador: también dispara
      // el push, igual que la asignación automática al crear el pedido.
      const [[repartidorInfo]] = await conn.query('SELECT usuario_id FROM repartidores WHERE id = ?', [repartidor_id]);
      if (repartidorInfo) {
        enviarPushAUsuario(repartidorInfo.usuario_id, {
          titulo: 'JMMotocourier',
          cuerpo: `¡Nuevo pedido asignado! Pedido #${id}.`,
          pedidoId: id
        }).catch(error => console.error('Error al enviar push de asignación manual:', error.message));
      }
    }

    res.json({ success: true, message: 'Pedido actualizado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// GET /api/pedidos/:id/mensajes
router.get('/:id/mensajes', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    conn = await pool.getConnection();
    const [mensajes] = await conn.query(
      `SELECT m.id, m.usuario_id, m.mensaje, m.created_at, u.nombre AS usuario_nombre
       FROM mensajes m
       LEFT JOIN usuarios u ON m.usuario_id = u.id
       WHERE m.pedido_id = ?
       ORDER BY m.created_at ASC, m.id ASC`,
      [id]
    );

    res.json(mensajes.map(m => ({
      id: m.id,
      usuario_id: m.usuario_id,
      usuario_nombre: m.usuario_nombre,
      mensaje: m.mensaje,
      timestamp: new Date(m.created_at).toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' })
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// POST /api/pedidos/:id/mensajes
router.post('/:id/mensajes', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const { usuario_id, mensaje } = req.body;
    const texto = String(mensaje || '').trim();

    if (!usuario_id) return res.status(400).json({ error: 'Falta identificar al usuario' });
    if (!texto) return res.status(400).json({ error: 'El mensaje no puede estar vacío' });

    conn = await pool.getConnection();

    // Una vez que el pedido se entrega (o se cancela) ya no tiene sentido que
    // cliente y repartidor sigan escribiéndose. Este chequeo es la barrera
    // real: el botón de chat se oculta en el frontend, pero esto evita que
    // alguien mande el mensaje pegándole directo a la API.
    const [[pedido]] = await conn.query(
      `SELECT p.estado, p.cliente_id, r.usuario_id AS repartidor_usuario_id
       FROM pedidos p
       LEFT JOIN repartidores r ON p.repartidor_id = r.id
       WHERE p.id = ?`,
      [id]
    );
    if (!pedido) {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    if (['entregado', 'cancelado'].includes(pedido.estado)) {
      return res.status(403).json({ error: 'Este pedido ya fue entregado: el chat quedó cerrado.' });
    }

    const [resultado] = await conn.query(
      'INSERT INTO mensajes (pedido_id, usuario_id, mensaje) VALUES (?, ?, ?)',
      [id, usuario_id, texto]
    );
    const [[usuario]] = await conn.query('SELECT nombre FROM usuarios WHERE id = ?', [usuario_id]);

    console.log(`💬 Mensaje en pedido #${id}: ${texto}`);

    // Aviso push al otro lado de la conversación: si escribe el cliente, le
    // llega al repartidor; si escribe el repartidor (o el administrador), le
    // llega al cliente. Así se enteran aunque tengan la app cerrada o el
    // celular bloqueado. No se espera la respuesta para no demorar el envío.
    const destinatarioId = Number(usuario_id) === Number(pedido.cliente_id)
      ? pedido.repartidor_usuario_id
      : pedido.cliente_id;
    if (destinatarioId && Number(destinatarioId) !== Number(usuario_id)) {
      enviarPushAUsuario(destinatarioId, {
        tipo: 'mensaje',
        titulo: `💬 ${usuario?.nombre || 'Nuevo mensaje'}`,
        cuerpo: texto.length > 120 ? `${texto.slice(0, 117)}...` : texto,
        pedidoId: Number(id)
      }).catch(error => console.error('Error al enviar push de mensaje:', error.message));
    }

    res.json({
      id: resultado.insertId,
      usuario_id,
      usuario_nombre: usuario?.nombre || null,
      mensaje: texto,
      timestamp: new Date().toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' })
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/pedidos/:id/calificacion
// El cliente que hizo el pedido califica al repartidor de 1 a 5 estrellas
// una vez entregado. Se guarda por pedido y además se recalcula el promedio
// del repartidor (repartidores.calificacion), que ya se muestra en el panel
// de admin y en el propio panel del repartidor.
router.put('/:id/calificacion', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const calificacion = Number(req.body.calificacion);

    if (!Number.isInteger(calificacion) || calificacion < 1 || calificacion > 5) {
      return res.status(400).json({ error: 'La calificación debe ser un número entero de 1 a 5.' });
    }

    conn = await pool.getConnection();

    const [[pedido]] = await conn.query('SELECT estado, repartidor_id, calificacion_repartidor FROM pedidos WHERE id = ?', [id]);
    if (!pedido) {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    if (pedido.estado !== 'entregado') {
      return res.status(400).json({ error: 'Solo se puede calificar un pedido que ya fue entregado.' });
    }
    if (!pedido.repartidor_id) {
      return res.status(400).json({ error: 'Este pedido no tiene un repartidor asignado.' });
    }
    if (pedido.calificacion_repartidor) {
      return res.status(400).json({ error: 'Este pedido ya fue calificado.' });
    }

    await conn.query('UPDATE pedidos SET calificacion_repartidor = ? WHERE id = ?', [calificacion, id]);

    // Promedio de todas las calificaciones que tiene ese repartidor hasta ahora.
    const [[{ promedio }]] = await conn.query(
      'SELECT AVG(calificacion_repartidor) AS promedio FROM pedidos WHERE repartidor_id = ? AND calificacion_repartidor IS NOT NULL',
      [pedido.repartidor_id]
    );
    await conn.query('UPDATE repartidores SET calificacion = ? WHERE id = ?', [promedio, pedido.repartidor_id]);

    res.json({ success: true, calificacion, promedioRepartidor: Number(promedio) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

router.reasignarPedidosPendientes = reasignarPedidosPendientes;

module.exports = router;