/**
 * Lógica de dominio pura de AromaPOS (sin E/S): cálculos de carta, pedidos y datos semilla.
 * La comparten el almacenamiento JSON local y el de PostgreSQL.
 */

export function seedMenu() {
  const ahora = new Date().toISOString();
  return [
    {
      id: 1,
      codigo: 'CAF-LAT-01',
      nombre: 'Latte Vainilla Artesanal',
      descripcion: 'Doble espresso arábica con leche texturizada y jarabe natural de vainilla.',
      categoria: 'Café de Especialidad',
      precio: 4.25,
      porciones: 18,
      tiempoPreparacion: 4,
      creado_en: ahora,
      actualizado_en: ahora
    },
    {
      id: 2,
      codigo: 'BEB-CLD-02',
      nombre: 'Cold Brew Naranja & Caramelo',
      descripcion: 'Extracción en frío de 16 horas con notas cítricas y hielo cristalino.',
      categoria: 'Bebidas Frías',
      precio: 4.75,
      porciones: 5,
      tiempoPreparacion: 3,
      creado_en: ahora,
      actualizado_en: ahora
    },
    {
      id: 3,
      codigo: 'PAN-CRO-03',
      nombre: 'Croissant de Almendras',
      descripcion: 'Hojaldre horneado con mantequilla francesa y láminas de almendra tostada.',
      categoria: 'Panadería',
      precio: 3.6,
      porciones: 4,
      tiempoPreparacion: 2,
      creado_en: ahora,
      actualizado_en: ahora
    },
    {
      id: 4,
      codigo: 'DES-AVO-04',
      nombre: 'Tostada Avocado & Huevo Pochado',
      descripcion: 'Pan de masa madre, aguacate machacado, huevo pochado y semillas de sésamo.',
      categoria: 'Desayunos',
      precio: 7.9,
      porciones: 12,
      tiempoPreparacion: 8,
      creado_en: ahora,
      actualizado_en: ahora
    },
    {
      id: 5,
      codigo: 'POS-VAS-05',
      nombre: 'Cheesecake Vasco de Frutos Rojos',
      descripcion: 'Porción cremosa horneada a alta temperatura con coulis artesanal de moras.',
      categoria: 'Postres',
      precio: 5.5,
      porciones: 2,
      tiempoPreparacion: 3,
      creado_en: ahora,
      actualizado_en: ahora
    },
    {
      id: 6,
      codigo: 'BEB-MAT-06',
      nombre: 'Matcha Latte Ceremonial',
      descripcion: 'Té verde matcha japonés batido con leche de avena orgánica.',
      categoria: 'Bebidas Frías',
      precio: 4.9,
      porciones: 14,
      tiempoPreparacion: 4,
      creado_en: ahora,
      actualizado_en: ahora
    }
  ];
}


export function clasificarEstadoStock(porciones) {
  const cantidad = Number(porciones) || 0;
  if (cantidad <= 0) return 'AGOTADO';
  if (cantidad <= 2) return 'CRITICO';
  if (cantidad <= 5) return 'BAJO';
  return 'OPTIMO';
}

export function calcularImpuesto(precio, tasa = 0.15) {
  const monto = Number(precio) || 0;
  if (monto <= 0) return 0;
  return Number((monto * tasa).toFixed(2));
}

export function enriquecerItemMenu(item) {
  const porciones = Number(item.porciones) || 0;
  const precio = Number(item.precio) || 0;
  const tiempoPreparacion = Number(item.tiempoPreparacion) || 1;
  const impuesto = calcularImpuesto(precio);
  const precioTotal = Number((precio + impuesto).toFixed(2));
  return {
    ...item,
    id: Number(item.id),
    precio,
    porciones,
    tiempoPreparacion,
    calculos: {
      impuesto,
      precioTotal,
      estadoStock: clasificarEstadoStock(porciones),
      requiereAlertaStock: porciones <= 5
    }
  };
}

export function calcularMetricasMenu(items) {
  const acc = items.reduce(
    (a, p) => {
      const porciones = Number(p.porciones) || 0;
      const precio = Number(p.precio) || 0;
      return {
        totalProductos: a.totalProductos + 1,
        totalPorciones: a.totalPorciones + porciones,
        valorTotalMenu: a.valorTotalMenu + porciones * precio,
        platosConStockBajo: a.platosConStockBajo + (porciones <= 5 ? 1 : 0)
      };
    },
    { totalProductos: 0, totalPorciones: 0, valorTotalMenu: 0, platosConStockBajo: 0 }
  );
  return {
    ...acc,
    valorTotalMenu: Number(acc.valorTotalMenu.toFixed(2))
  };
}

export function calcularResumenPedidos(pedidos) {
  const acc = pedidos.reduce(
    (a, p) => ({
      totalPedidos: a.totalPedidos + 1,
      pendientesCocina: a.pendientesCocina + (p.estado === 'EN_PREPARACION' ? 1 : 0),
      listos: a.listos + (p.estado === 'LISTO' ? 1 : 0),
      entregados: a.entregados + (p.estado === 'ENTREGADO' ? 1 : 0),
      recaudacionTotal: a.recaudacionTotal + (Number(p.total) || 0)
    }),
    { totalPedidos: 0, pendientesCocina: 0, listos: 0, entregados: 0, recaudacionTotal: 0 }
  );
  return {
    ...acc,
    recaudacionTotal: Number(acc.recaudacionTotal.toFixed(2))
  };
}

/**
 * Construye las líneas y totales de un pedido a partir del stock vigente.
 * @param {Map<number, object>} menuPorId ítems de carta indexados por id
 * @param {Array<{menuId: number, cantidad: number}>} items líneas ya agrupadas por menuId
 * @returns {{ error: { status: number, codigo: string, mensaje: string } } | { lineas: object[], subtotal: number, impuesto: number, total: number, tiempoEstimadoMin: number }}
 */
export function construirPedido(menuPorId, items) {
  const lineas = [];
  let subtotal = 0;
  let impuesto = 0;
  let tiempoEstimadoMin = 0;

  for (const reqItem of items) {
    const menuItem = menuPorId.get(reqItem.menuId);
    if (!menuItem) {
      return { error: { status: 404, codigo: 'NOT_FOUND', mensaje: `El ítem de menú #${reqItem.menuId} ya no existe.` } };
    }
    const precio = Number(menuItem.precio);
    const porciones = Number(menuItem.porciones);
    if (porciones < reqItem.cantidad) {
      return {
        error: {
          status: 409,
          codigo: 'PORCIONES_INSUFICIENTES',
          mensaje: `Porciones insuficientes para '${menuItem.nombre}': disponibles ${porciones}, solicitadas ${reqItem.cantidad}.`
        }
      };
    }

    const subtotalLinea = Number((precio * reqItem.cantidad).toFixed(2));
    subtotal += subtotalLinea;
    impuesto += Number((calcularImpuesto(precio) * reqItem.cantidad).toFixed(2));
    tiempoEstimadoMin = Math.max(tiempoEstimadoMin, Number(menuItem.tiempoPreparacion) || 3);

    lineas.push({
      menuId: Number(menuItem.id),
      codigo: menuItem.codigo,
      nombre: menuItem.nombre,
      cantidad: reqItem.cantidad,
      precioUnitario: precio,
      subtotalLinea
    });
  }

  subtotal = Number(subtotal.toFixed(2));
  impuesto = Number(impuesto.toFixed(2));
  return { lineas, subtotal, impuesto, total: Number((subtotal + impuesto).toFixed(2)), tiempoEstimadoMin };
}
