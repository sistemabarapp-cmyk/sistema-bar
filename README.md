# SISTEMA BAR 🍺 · BAR System

**Básicamente Amigos Reclamando** (español) · **Banter And Replays** (inglés)

**¿Te desafiaron a un partido de fútbol? Hacela completa y poné de manera gratuita el SISTEMA BAR.**

El VAR casero y gratis para fútbol 5, 7 y 11 entre amigos, torneos internos y desafíos. Filmás con el celular, el árbitro revisa la jugada en cámara lenta desde su celu o tablet, con chat y audio en vivo.

👉 **Usalo acá:** https://sistemabar.com.ar

## Cómo funciona

| Rol | Quién | Qué hace |
|---|---|---|
| 🧑‍⚖️ Árbitro | 1 persona | Crea el partido, ve las 2 cámaras en vivo, revisa y decide. |
| 📹 Encargado Equipo A | 1 persona, solo 1 | Filma desde su lado. Desde su celu el DT pide el BAR. |
| 📹 Encargado Equipo B | 1 persona, solo 1 | Lo mismo, del otro lado. |

### Reglas del BAR
- **2 reclamos por equipo, como en el tenis** (configurable). Si el DT reclama y no tenía razón, pierde un reclamo. Si tenía razón, lo conserva.
- **El árbitro puede revisar de oficio** cuando tenga una duda, y los encargados pueden avisarle que hay una duda.
- **Cada cámara guarda los últimos 2 minutos** (configurable: 1, 2 o 3). Al revisar se manda el tramo elegido (15 s a 2 min).
- **Sanción**: si el encargado de un equipo no grabó la jugada (se desconectó, apagó la pantalla, salió de la app o su cámara no tenía video), el equipo queda **sancionado y no puede pedir más BAR** en el partido. El sistema lo detecta solo y el árbitro también puede sancionar a mano si la jugada no se ve.
- **Las jugadas revisadas no se pueden borrar**: quedan guardadas en el celu del árbitro (y la copia de cada cámara en el celu del encargado) y la app no tiene ninguna opción para eliminarlas.
- Un solo encargado por lado: si alguien más intenta entrar como cámara del mismo equipo, el sistema lo rechaza.

### En la revisión
Ángulos sincronizados, cámara lenta (0.1× a 1×), cuadro por cuadro, ±1 segundo, línea de tiempo y pantalla grande al tocar un ángulo.

## Idiomas y países 🌍
| Página | Para quién | Marca | Cómo habla |
|---|---|---|---|
| `/` | Mundo hispano (y portugués/italiano) | SISTEMA BAR | Español |
| `/en/` | **Resto del mundo** (Holanda, China, Japón, Alemania, India…) | BAR System | Inglés internacional simple, sin modismos |
| `/uk/` | Reino Unido, Irlanda, Australia, Nueva Zelanda | BAR System | Inglés británico (football, gaffer, £0) |
| `/us/` | Estados Unidos y Canadá | BAR System | Inglés de EE.UU. (soccer, coach, game, $0) |

- Todas las versiones arrancan con una línea que explica qué es: *“BAR System = a VAR system for football matches with friends”*.
- La primera vez, la página detecta el idioma y la región del celular y te lleva a la versión que corresponde. Los buscadores no son redirigidos.
- El botón **EN / ES** del encabezado cambia el idioma y lo recuerda. Al pie hay links a las cuatro versiones.
- Cada versión tiene sus propios títulos, descripción, imagen para redes y `hreflang` para Google.
- Dentro de un partido, cada celular ve todo en su idioma: entre celulares viajan claves, no textos.
- **Para editar textos:** cambiá `i18n.js` (o la estructura en `src/template.html`) y corré `python3 build.py`, que genera `index.html`, `en/index.html`, `uk/index.html` y `us/index.html`.
- **Para sumar un idioma:** agregá un bloque en `i18n.js` y una entrada en `PAGES` de `build.py`.

## Logo
Kit para estampar (remeras, tazas, stickers) en `brand/`: versión con fondo, para fondo claro y para fondo oscuro, en SVG y PNG de 2048 px. Ver `brand/LEEME.txt`.

## Diseño
Concepto “pizarra de bar + pizarra táctica”: tiza, madera, cinta, sellos y cerveza. Tipografías Rubik Dirt (OFL), Permanent Marker (Apache 2.0) e Inter (OFL), alojadas en `fonts/`.

## Tecnología (todo gratis)
- HTML + CSS + JavaScript, sin servidor propio. Hosting gratis en GitHub Pages.
- **WebRTC** vía [PeerJS](https://peerjs.com/) y su servidor público gratuito para conectar los celulares.
- `MediaRecorder` para la grabación continua en segmentos de 10 s.
- `IndexedDB` para guardar las jugadas revisadas en el dispositivo.
- App instalable (PWA): “Agregar a la pantalla de inicio”.

## Requisitos y consejos
- Celulares con Chrome (Android) o Safari (iPhone) actualizados.
- Trípode o soporte, y power bank: filmar y transmitir gasta batería.
- **No bloquees la pantalla ni cambies de app** en el celu que filma: el navegador corta la cámara y tu equipo puede quedar sancionado.
- Cada cámara usa ~1,5 Mbps en vivo. Cada revisión de 30 s manda ~5 MB al árbitro.
- Algunas compañías de celular bloquean la conexión directa entre teléfonos. Si una cámara no aparece, probá con todos en el mismo WiFi o hotspot.

## Publicidad (Google AdSense)
Los espacios para anuncios ya están en la página y se activan editando `config.js`. Ver la guía de monetización entregada junto al proyecto. Resumen:
1. Dominio propio: **sistemabar.com.ar** (archivo `CNAME`). Falta delegar el DNS a GitHub Pages.
2. Crear la cuenta de AdSense, agregar el dominio y pegar tu `ca-pub-…` en `config.js`.
3. Cuando aprueben, crear los bloques de anuncios y completar los `slots` en `config.js`, y poner tu línea en `ads.txt`.

Los anuncios nunca se muestran sobre la cámara ni al lado de los botones de revisión, para respetar las políticas de Google sobre clics accidentales.

## Licencia
MIT. Herramienta recreativa: no es un sistema oficial de ninguna federación.
