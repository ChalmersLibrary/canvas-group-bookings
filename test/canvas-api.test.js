/*
 * What the Canvas API module gets from its http client: the request it sends, the response it
 * reads, the pages it follows, and the error shape its catch blocks inspect.
 *
 * This exists to stand under updates of axios and of follow-redirects beneath it. The module
 * reads response.data, response.headers.link and error.response.status directly, and posts
 * conversations as multipart built by form-data, so a change in any of those would surface as
 * a broken teacher page or a message that never arrives rather than as a failed request.
 *
 * A stand-in http server plays Canvas, so the client's own request path is exercised rather than
 * stubbed. The OAuth module is replaced, because requiring it otherwise reaches a real Postgres.
 */
'use strict';

/* Must come first: moves the process into a temp directory before the logging module resolves its
   relative './logs' path, and before dotenv can find the developer's .env. */
const sandbox = require('./helpers/sandbox');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const TOKEN = { token_type: 'Bearer', access_token: 'THE-ACCESS-TOKEN', user_id: 4711 };

/* Replace a module by its resolved filename, before anything requires it for real. */
const stubModule = (relative, exports) => {
    const resolved = require.resolve(path.join(__dirname, '..', relative));

    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

/* A server whose answer each test sets, recording every request it receives. */
const standIn = () => {
    const server = http.createServer((req, res) => {
        let body = '';

        req.setEncoding('utf8');
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            server.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            server.handler(req, res, body);
        });
    });

    server.requests = [];
    server.handler = (req, res) => { res.writeHead(500); res.end(); };

    return server;
};

const listen = async (server) => {
    server.listen(0, '127.0.0.1');
    await new Promise((r) => server.on('listening', r));

    return `http://127.0.0.1:${server.address().port}`;
};

const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
};

test('the Canvas API client', async (t) => {
    const canvas = standIn();
    const elsewhere = standIn();
    const base = await listen(canvas);
    const other = await listen(elsewhere);

    t.after(() => {
        canvas.close();
        elsewhere.close();
        sandbox.cleanup();
    });

    /* Set before requiring: the module reads its host when it loads, and the logger its level.
       Below production the logger writes whole error objects to stdout, which the test runner
       reads its results from. */
    process.env.NODE_ENV = 'production';
    process.env.AUTH_HOST = base;
    delete process.env.API_HOST;

    stubModule('src/auth/oauth2.js', { refreshAccessToken: async () => ({ success: false }) });

    const api = require('../src/api/canvas');

    /* Every test uses its own course id, because the group category listing is cached by it. */
    let course = 100;

    await t.test('a GET carries the user token and yields the parsed body', async () => {
        canvas.requests.length = 0;
        canvas.handler = (req, res) => json(res, 200, [ { id: 1, name: 'Labbgrupper', extra: 'dropped' } ]);

        const categories = await api.getCourseGroupCategories(++course, TOKEN);

        assert.deepEqual(categories, [ { id: 1, name: 'Labbgrupper' } ]);
        assert.equal(canvas.requests.length, 1);
        assert.equal(canvas.requests[0].method, 'GET');
        assert.equal(canvas.requests[0].url, `/api/v1/courses/${course}/group_categories?per_page=25`);
        assert.equal(canvas.requests[0].headers.authorization, 'Bearer THE-ACCESS-TOKEN');
    });

    await t.test('every page named by a Link header is fetched and the pages are joined', async () => {
        canvas.requests.length = 0;
        canvas.handler = (req, res) => {
            if (new URL(req.url, base).searchParams.get('page') === '2') {
                json(res, 200, [ { id: 2, name: 'Andra' } ]);
            }
            else {
                json(res, 200, [ { id: 1, name: 'Första' } ], {
                    link: `<${base}/api/v1/courses/${course}/group_categories?page=2&per_page=25>; rel="next", <${base}/api/v1/courses/${course}/group_categories?page=1&per_page=25>; rel="first"`
                });
            }
        };

        const categories = await api.getCourseGroupCategories(++course, TOKEN);

        assert.deepEqual(categories, [ { id: 1, name: 'Första' }, { id: 2, name: 'Andra' } ]);
        assert.equal(canvas.requests.length, 2);
        assert.equal(canvas.requests[1].headers.authorization, 'Bearer THE-ACCESS-TOKEN');
    });

    await t.test('a refused request rejects with the response the catch block reads', async () => {
        /* The catch reads error.response.status and its headers without a guard, so a client that
           stopped attaching the response would turn every refusal into a TypeError. */
        canvas.handler = (req, res) => json(res, 401, { errors: [ { message: 'Invalid access token.' } ] }, { 'www-authenticate': 'Bearer realm="canvas-lms"' });

        await assert.rejects(
            () => api.getCourseGroupCategories(++course, TOKEN),
            (error) => error.response?.status === 401 && error.response.headers['www-authenticate'] !== undefined
        );
    });

    await t.test('a redirect within Canvas is followed with the token', async () => {
        canvas.requests.length = 0;
        canvas.handler = (req, res) => {
            if (req.url.startsWith('/moved')) {
                json(res, 200, [ { id: 3, name: 'Flyttad' } ]);
            }
            else {
                res.writeHead(302, { location: `${base}/moved` });
                res.end();
            }
        };

        const categories = await api.getCourseGroupCategories(++course, TOKEN);

        assert.deepEqual(categories, [ { id: 3, name: 'Flyttad' } ]);
        assert.equal(canvas.requests[1].headers.authorization, 'Bearer THE-ACCESS-TOKEN');
    });

    await t.test('a redirect to another host is followed without the token', async () => {
        /* The access token is a credential for the user's whole Canvas account, and the only thing
           keeping it from a host Canvas redirects to is the redirect library dropping it. */
        canvas.handler = (req, res) => {
            res.writeHead(302, { location: `${other}/elsewhere` });
            res.end();
        };
        elsewhere.requests.length = 0;
        elsewhere.handler = (req, res) => json(res, 200, []);

        await api.getCourseGroupCategories(++course, TOKEN);

        assert.equal(elsewhere.requests.length, 1);
        assert.equal(elsewhere.requests[0].headers.authorization, undefined);
    });

    await t.test('a conversation to groups is posted as multipart with every recipient', async () => {
        canvas.requests.length = 0;
        canvas.handler = (req, res) => json(res, 201, [ { id: 9001 } ]);

        const result = await api.createConversation([ 'group_7', 'group_8' ], 'Ämne: bokning', 'Hej på er,\nvälkomna!', TOKEN);
        const sent = canvas.requests[0];

        assert.deepEqual(result, [ { id: 9001 } ]);
        assert.equal(sent.method, 'POST');
        assert.equal(sent.url, '/api/v1/conversations');
        assert.equal(sent.headers.authorization, 'Bearer THE-ACCESS-TOKEN');
        assert.match(sent.headers['content-type'], /^multipart\/form-data; boundary=/);

        const field = (name) => [ ...sent.body.matchAll(new RegExp(`name="${name.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^]*?)\\r\\n--`, 'g')) ].map((m) => m[1]);

        assert.deepEqual(field('recipients[]'), [ 'group_7', 'group_8' ]);
        assert.deepEqual(field('group_conversation'), [ 'true' ]);
        assert.deepEqual(field('subject'), [ 'Ämne: bokning' ]);
        assert.deepEqual(field('body'), [ 'Hej på er,\nvälkomna!' ]);
    });

    await t.test('a conversation to one user is posted as a new private conversation', async () => {
        canvas.requests.length = 0;
        canvas.handler = (req, res) => json(res, 201, [ { id: 9002 } ]);

        await api.createConversation(4711, 'Ämne', 'Text', TOKEN);

        const body = canvas.requests[0].body;

        assert.match(body, /name="recipients\[\]"\r\n\r\n4711\r\n/);
        assert.match(body, /name="group_conversation"\r\n\r\nfalse\r\n/);
        assert.match(body, /name="force_new"\r\n\r\ntrue\r\n/);
    });

    await t.test('a refused conversation is reported with the reason the caller logs', async () => {
        canvas.handler = (req, res) => json(res, 400, { errors: { recipients: 'invalid' } });

        await assert.rejects(
            () => api.createConversation('group_7', 'Ämne', 'Text', TOKEN),
            /^Error: 400, Bad Request/
        );
    });
});
