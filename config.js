/* ============================================================
   CONFIGURACIÓN DE PUBLICIDAD (Google AdSense)
   Cuando Google apruebe tu cuenta, completá estos datos y
   subí el cambio. Mientras estén vacíos, no se muestra ningún anuncio.
   ============================================================ */
window.BAR_CONFIG = {
  // Tu ID de editor de AdSense, ej: 'ca-pub-1234567890123456'
  adsenseClient: '',
  // IDs de los bloques de anuncios que crees en AdSense (Anuncios > Por bloque de anuncios).
  // Si dejás alguno vacío, ese espacio no muestra nada.
  slots: {
    landing1: '',   // página de inicio, después de las ventajas
    landing2: '',   // página de inicio, al final
    forms: '',      // pantallas de "Crear partido" y "Unirme"
    panel: '',      // abajo de todo en el panel del árbitro
  },
  // Opcional: servidor PeerJS propio (si algún día no querés depender del gratuito).
  // Ej: { host: 'mi-servidor.com', port: 443, path: '/bar', secure: true }
  peer: null,
};
