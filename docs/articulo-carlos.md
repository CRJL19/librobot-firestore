---
title: "Un chatbot que consulta y modifica Firestore en lenguaje natural: Gemini, function calling y despliegue automático sin gastar un sol"
tags: ai, firebase, gemini, githubactions
---

# Un chatbot que consulta y modifica Firestore en lenguaje natural: Gemini, function calling y despliegue automático sin gastar un sol

**Autor:** Carlos Jimenez Laura
**Curso:** Base de Datos II · Universidad Privada de Tacna
**Proyecto grupal:** LibroBot, desarrollado junto con Arturo Cutipa Flores

¿Y si en lugar de escribir una consulta pudieras preguntarle a la base de datos «¿cuál es el libro más vendido?» y obtener la respuesta correcta? En este proyecto construimos **LibroBot**, un chatbot que responde preguntas sobre la base de datos de una librería y también propone cambios: subir un precio, registrar un pedido o dar de alta un cliente. Los datos viven en **Google Cloud Firestore** y el lenguaje natural lo entiende **Gemini**.

En este artículo explico cómo está construido por dentro: cómo el modelo se conecta con la base de datos mediante *function calling*, por qué el modelo nunca escribe consultas libres y cómo automatizamos las pruebas y el despliegue. Esas fueron mis partes del trabajo.

## Enlaces del proyecto

- **Repositorio público:** https://github.com/CRJL19/librobot-firestore
- **Aplicación en producción:** https://librobot-firestore.onrender.com
- **Video de demostración (menos de 5 minutos):** `[enlace al video]`

![LibroBot en producción: chat a la izquierda y la base de datos en vivo a la derecha](https://raw.githubusercontent.com/CRJL19/librobot-firestore/main/docs/capturas/01-app-inicio.jpg)

## El stack, con costo cero

Una condición del grupo fue que **nada cobrara**: es un laboratorio y no queríamos registrar una tarjeta. Todo el stack funciona en planes gratuitos:

| Capa | Tecnología | Plan |
|---|---|---|
| Modelo de lenguaje | Gemini (Google AI Studio) | Gratuito, sin facturación |
| Base de datos | Cloud Firestore | Spark (gratuito) |
| Backend | Node.js 24 + Express | — |
| Hosting | Render (contenedor Docker) | Free |
| CI/CD | GitHub Actions | Gratuito en repositorios públicos |

La API key de Gemini se creó en un proyecto **sin cuenta de facturación**. Así, si se agota la cuota, la API responde con un error 429 en vez de cobrar.

## La idea central: el modelo no escribe consultas

La forma más tentadora de hacer un chatbot sobre una base de datos es pedirle al modelo que genere la consulta (SQL, o el código de Firestore) y ejecutarla. Es frágil y peligroso: el modelo puede inventar campos, equivocarse de sintaxis o, si alguien lo engaña, generar una consulta destructiva.

Nosotros usamos **function calling**. Al modelo se le entregan siete herramientas con parámetros fijos, descritos en JSON Schema, y él solo decide cuál usar y cómo rellenarla:

| Herramienta | Qué hace | ¿Se aplica sola? |
|---|---|---|
| `consultar` | Filtra, ordena y limita documentos | Sí, es lectura |
| `calcular` | Cuenta, suma, promedia, mínimo o máximo, con agrupación | Sí, es lectura |
| `obtener_documento` | Lee un documento por id | Sí, es lectura |
| `proponer_creacion` | Propone crear un libro o un cliente | No, espera confirmación |
| `proponer_cambio` | Propone modificar campos | No, espera confirmación |
| `proponer_eliminacion` | Propone eliminar un documento | No, espera confirmación |
| `proponer_pedido` | Propone un pedido que descuenta stock | No, espera confirmación |

Por ejemplo, la definición de `calcular` limita la colección y la operación a listas cerradas:

```js
{
  name: 'calcular',
  input_schema: {
    type: 'object',
    properties: {
      coleccion: { type: 'string', enum: ['libros', 'clientes', 'pedidos', 'detalle_pedidos'] },
      operacion: { type: 'string', enum: ['contar', 'sumar', 'promedio', 'minimo', 'maximo'] },
      campo: { type: 'string' },
      filtros: filters,
      agrupar_por: { type: 'string' },
    },
    required: ['coleccion', 'operacion'],
  },
}
```

Aunque el modelo «pida» algo fuera del esquema, el servidor vuelve a validar cada parámetro con **zod** antes de tocar Firestore. Si un campo no existe, la herramienta devuelve un error que enumera los campos válidos, y el modelo se corrige solo en la siguiente vuelta.

## El ciclo de herramientas

Cada mensaje de la persona dispara un pequeño bucle en el servidor (`src/chat.js`):

1. Se envía a Gemini el historial, la descripción del esquema y las siete herramientas.
2. Si Gemini responde con una o varias `functionCall`, el servidor las ejecuta contra Firestore.
3. Los resultados vuelven al modelo como `functionResponse`, todos juntos y en el mismo orden.
4. Se repite hasta que el modelo responde con texto, con un máximo de 8 vueltas.

```js
for (let iteration = 0; iteration < maxIterations && !finished; iteration += 1) {
  const response = await callModel(conversation, signal);
  const content = response.candidates?.[0]?.content;
  conversation.contents.push({ role: 'model', parts: content.parts });

  const calls = content.parts.filter((part) => part.functionCall).map((part) => part.functionCall);
  if (calls.length === 0) break; // respuesta final en texto

  const responses = [];
  for (const call of calls) {
    const result = await runTool({ db, conversationId: id }, call.name, call.args ?? {});
    responses.push({ functionResponse: { name: call.name, response: functionResponse(call, result) } });
  }
  conversation.contents.push({ role: 'user', parts: responses });
}
```

Dos detalles costaron depuración:

- **Las firmas de razonamiento.** Los modelos Gemini recientes devuelven un `thoughtSignature` junto a cada llamada a herramienta y lo exigen de vuelta en la siguiente petición. Por eso guardamos el contenido del modelo **completo**, sin reconstruirlo.
- **La alternancia de roles.** Gemini espera turnos `user` y `model` alternados. Si un turno falla a mitad de camino, lo descartamos entero (*rollback*) para que el historial nunca quede en un estado inválido.

La interfaz muestra cada paso: qué herramienta se ejecutó, con qué filtros y qué devolvió. Así se puede auditar de dónde salió cada cifra.

![Pregunta «¿Cuál es el libro más vendido?»: el modelo usa calcular sobre la vista detalle_pedidos y responde con el resultado real](https://raw.githubusercontent.com/CRJL19/librobot-firestore/main/docs/capturas/02-consulta-mas-vendido.jpg)

## Una vista para las preguntas difíciles

«¿Cuál es el libro más vendido?» parece simple, pero en Firestore los libros vendidos están dentro del arreglo `items` de cada pedido. Para que el modelo no tenga que recorrer pedidos y sumar a mano, creamos `detalle_pedidos`, una **vista virtual de solo lectura** con una fila por libro vendido. Con ella la pregunta se resuelve en una sola llamada:

```json
{ "coleccion": "detalle_pedidos", "operacion": "sumar", "campo": "cantidad", "agrupar_por": "titulo" }
```

Las cifras las calcula el servidor, nunca el modelo. El *prompt* del sistema lo deja claro: «Para totales, promedios y rankings usa calcular, no sumes a mano».

## Las escrituras: proponer, confirmar, ejecutar

Ninguna herramienta de escritura modifica la base directamente. `proponer_cambio`, por ejemplo, valida los datos, calcula el «antes y después» y guarda una **operación pendiente** en la colección `_operaciones`. La interfaz la muestra con los botones **Confirmar** y **Cancelar**:

![Propuesta de cambio de precio con el valor antes y después, esperando confirmación](https://raw.githubusercontent.com/CRJL19/librobot-firestore/main/docs/capturas/03-propuesta-cambio.jpg)

Solo al confirmar se ejecuta el cambio, **dentro de una transacción** de Firestore que vuelve a validar todo. Esto importa en los pedidos: si entre la propuesta y la confirmación otro pedido agotó el stock, la transacción falla y la operación queda registrada como «fallida» en vez de dejar el stock en negativo.

![Cambio confirmado: el panel de datos se actualiza al instante](https://raw.githubusercontent.com/CRJL19/librobot-firestore/main/docs/capturas/04-cambio-confirmado.jpg)

## Pruebas sin gastar cuota

Probar un chatbot tiene un problema: cada llamada al modelo real consume cuota y la respuesta cambia de una ejecución a otra. Lo resolvimos en dos niveles:

1. **`npm test` (27 pruebas):** el SDK de Gemini se reemplaza por un cliente falso con guion (`fakeClient`), que devuelve las llamadas a herramientas que nosotros decidimos. Se ejecuta contra el **emulador de Firestore**, así que prueba de verdad las consultas, las transacciones, los errores de la API, el límite diario y el cambio de modelo cuando Google está saturado.
2. **`npm run eval` (7 preguntas reales):** hace preguntas con respuesta conocida al modelo real, también contra el emulador. Por ejemplo, «¿cuánto suman los pedidos pendientes?» debe dar exactamente S/ 319.60.

## Despliegue automático con GitHub Actions

El workflow `ci-cd.yml` tiene tres trabajos:

```yaml
jobs:
  test:     # npm ci, npm run check y npm test contra el emulador de Firestore
  docker:   # docker build de la imagen de producción
  deploy:   # needs: [test, docker] -> POST al Deploy Hook de Render
```

En Render desactivamos el *Auto-Deploy* (`autoDeploy: false` en `render.yaml`). Así **el único camino a producción pasa por las pruebas**: si una prueba falla, el Deploy Hook nunca se dispara. La URL del hook vive en los *secrets* de GitHub, nunca en el repositorio.

![GitHub Actions: pruebas, imagen Docker y despliegue en verde](https://raw.githubusercontent.com/CRJL19/librobot-firestore/main/docs/capturas/05-ci-cd-verde.jpg)

La infraestructura también está en el repositorio: `render.yaml` es un **Blueprint** que crea el servicio web. Las dos variables secretas (`GEMINI_API_KEY` y `FIREBASE_SERVICE_ACCOUNT`) tienen `sync: false`, así que Render las pide al crear el servicio y nunca se guardan en Git.

## Lo que aprendí

- **Function calling es más seguro que generar consultas.** El modelo elige entre opciones cerradas y el servidor valida todo. El peor caso es una consulta de lectura equivocada, no un borrado.
- **Las cifras deben salir de una herramienta.** El modelo es bueno entendiendo la pregunta y redactando, pero las sumas las hace el servidor.
- **Los servicios gratuitos se saturan.** El día del despliegue el modelo principal respondía error 503 y el SDK reintentaba hasta cinco veces, con esperas de hasta un minuto. Limitamos cada petición a 30 segundos y un reintento, y agregamos un cambio automático al siguiente modelo gratuito, con una pausa de 5 minutos para el saturado. En producción quedó como principal `gemini-3.5-flash-lite`, que acertó 7 de 7 en la evaluación.
- **El CI/CD es la red de seguridad.** Con el despliegue condicionado a las pruebas, subir un cambio a producción pasó a ser simplemente hacer `git push`.

## Cómo ejecutarlo

```bash
git clone https://github.com/CRJL19/librobot-firestore
cd librobot-firestore
npm ci
export GEMINI_API_KEY=...   # clave gratuita de https://aistudio.google.com/apikey
npm run dev                 # emulador de Firestore + datos de ejemplo en http://localhost:3000
```

El README del repositorio explica cómo desplegarlo desde cero en Render y Firebase con los planes gratuitos.
