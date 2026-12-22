'use strict';

const config = require('wild-config');
const express = require('express');
const router = new express.Router();
const handler = require('../lib/handler');
const db = require('../lib/db');
const libmime = require('libmime');
const mailsplit = require('mailsplit');
const util = require('util');
const SearchString = require('search-string').default;
const Joi = require('joi');
const MongoPaging = require('mongo-cursor-pagination');

/* GET home page. */
router.get('/', (req, res, next) => {
    handler.fetchZoneList((err, zones) => {
        if (err) {
            return next(err);
        }

        handler.fetchCounters(zones, (err, zones, top, totals) => {
            if (err) {
                return next(err);
            }

            handler.fetchBlacklist((err, blacklist) => {
                if (err) {
                    return next(err);
                }

                res.render('index', {
                    title: 'Web Admin',
                    zones: zones.map((zone, i) => {
                        zone.index = i + 1;
                        return zone;
                    }),
                    top,
                    totals,
                    blacklist: blacklist.length
                });
            });
        });
    });
});

const QUEUE_FILTERS = ['q', 'from', 'recipient', 'response', 'user'];

const queueSchema = Joi.object({
    sort: Joi.string().valid('id', 'created', 'queued', 'from', 'recipient', 'response').empty('').default('id'),
    order: Joi.string().valid('asc', 'desc').empty('').default('desc'),
    page: Joi.number().integer().min(1).empty('').default(1),
    pageSize: Joi.number().integer().min(1).max(1000).empty('').default(config.pageSize),
    ...Object.fromEntries(QUEUE_FILTERS.map(key => [key, Joi.string().trim().max(255).empty('')]))
});

router.get('/zone/:zone/:type', (req, res, next) => {
    let result = queueSchema.validate(req.query, { convert: true, stripUnknown: true });
    if (result.error) {
        req.flash('danger', result.error.message);
        return res.redirect(`/zone/${encodeURIComponent(req.params.zone)}/${encodeURIComponent(req.params.type)}`);
    }
    let { sort, order, page, pageSize } = result.value;
    let filters = {};
    for (let key of QUEUE_FILTERS) {
        if (result.value[key]) {
            filters[key] = result.value[key];
        }
    }
    let start = (page - 1) * pageSize;

    handler.fetchCounter(req.params.zone, (err, counter) => {
        if (err) {
            return next(err);
        }

        handler.fetchQueued(req.params.zone, req.params.type, { sort, order, start, pageSize, ...filters }, (err, queue) => {
            if (err) {
                return next(err);
            }

            // an older ZoneMTA answers without total and ignores the filters
            let hasTotal = typeof queue.total === 'number';
            let hasFilter = Object.keys(filters).length > 0;
            let hasNext = hasTotal && !queue.totalCapped ? start + queue.list.length < queue.total : queue.list.length === pageSize;

            let zoneUrl = `/zone/${encodeURIComponent(req.params.zone)}/${encodeURIComponent(req.params.type)}`;
            let filterParams = new URLSearchParams(filters);
            if (pageSize !== config.pageSize) {
                filterParams.set('pageSize', pageSize);
            }
            let pageParams = new URLSearchParams(filterParams);
            pageParams.set('sort', sort);
            pageParams.set('order', order);

            res.render('zone', {
                title: req.params.zone,
                zone: req.params.zone,
                type: req.params.type,
                counter,
                isActive: req.params.type !== 'deferred',
                isDeferred: req.params.type === 'deferred',
                items: queue.list.map((item, i) => {
                    item.index = start + i + 1;
                    return item;
                }),

                filters,
                hasFilter,
                filterIgnored: hasFilter && !hasTotal,
                advancedFilter: ['from', 'recipient', 'response', 'user'].some(key => filters[key]),
                sort,
                order,
                pageSize,

                hasTotal,
                total: queue.total,
                totalCapped: queue.totalCapped,
                page,
                pages: hasTotal ? Math.max(Math.ceil(queue.total / pageSize), 1) : false,
                pageUrl: `${zoneUrl}?${pageParams}&page=${page}`,
                prevUrl: page > 1 ? `${zoneUrl}?${pageParams}&page=${page - 1}` : false,
                nextUrl: hasNext ? `${zoneUrl}?${pageParams}&page=${page + 1}` : false,

                sortId: sort === 'id',
                sortCreated: sort === 'created',
                sortQueued: sort === 'queued',
                sortFrom: sort === 'from',
                sortRecipient: sort === 'recipient',
                sortResponse: sort === 'response',

                sortOrderAsc: order === 'asc',
                sortOrderDesc: order === 'desc',

                sortOrder: order,

                sortBaseUrl: `${zoneUrl}?${filterParams.size ? filterParams + '&' : ''}s=1`
            });
        });
    });
});

router.get('/message/:id', (req, res, next) => {
    let id = (req.params.id || '').toString().trim();
    let seq;
    let seqTo;

    if (id.indexOf('.') >= 0) {
        seq = id.substr(id.lastIndexOf('.') + 1);
        id = id.substr(0, id.lastIndexOf('.'));
    }

    db.client
        .collection('messages')
        .find({ id: req.params.id })
        .sort({ t: 1 })
        .toArray()
        .catch(() => [])
        .then(logEntries => {
            logEntries = [].concat(logEntries || []).map(entry => {
                if (seq && entry.seq && entry.seq === seq && !seqTo) {
                    seqTo = entry.to;
                }
                let data = {
                    time: entry.t.toISOString(),
                    id: entry.id + (entry.seq ? '.' + entry.seq : ''),
                    action: entry.action,
                    actionLabel: {
                        SPAMCHECK: 'default',
                        QUEUED: 'primary',
                        DEFERRED: 'warning',
                        ACCEPTED: 'success',
                        REJECTED: 'danger',
                        DELETED: 'danger',
                        DROP: 'danger'
                    }[entry.action],
                    message: Object.keys(entry)
                        .filter(key => !['t', 'e', 'id', 'seq', 'action', '_id'].includes(key))
                        .map(key => {
                            let value = (entry[key] || '').toString().trim();
                            switch (key) {
                                case 'size':
                                case 'body':
                                    value += ' B';
                                    break;
                                case 'start':
                                case 'timer':
                                    value = (Number(value) || 0) / 1000 + ' sec';
                                    break;
                            }
                            return {
                                key,
                                value
                            };
                        })
                        .filter(data => data.value)
                        .sort((a, b) => a.key.localeCompare(b.key))
                };
                return data;
            });

            handler.fetchMessageData(id, (err, message) => {
                if (err) {
                    err.logId = id;
                    err.logSeq = seq;
                    err.seqTo = seqTo;
                    err.logEntries = logEntries;
                    return next(err);
                }

                message.meta = message.meta || {};
                message.headers = message.headers || [];

                let time = (typeof message.meta.time === 'number' && message.meta.time) || Date.now();

                message.logId = id;
                message.logSeq = seq;
                message.seqTo = seqTo;
                message.logEntries = logEntries;
                message.created = new Date(time).toISOString();

                if (message.meta.expiresAfter) {
                    message.meta.expiresAfter = new Date(message.meta.expiresAfter).toISOString();
                }

                let headers = new mailsplit.Headers(message.meta.headers || []);
                message.subject = headers.getFirst('subject');
                try {
                    message.subject = libmime.decodeWords(message.subject);
                } catch {
                    // ignore
                }

                if (message.meta.spam && message.meta.spam.default) {
                    message.spamStatus = true;
                    switch (message.meta.spam.default.action) {
                        case 'no action':
                            message.spamLabel = 'success';
                            message.spamText = 'Clean';
                            break;
                        case 'reject':
                            message.spamLabel = 'danger';
                            message.spamText = 'Spam';
                            break;
                        default:
                            message.spamLabel = 'warning';
                            message.spamText = (message.meta.spam.default.action || '').replace(/^\w/, c => c.toUpperCase());
                    }
                    message.spamScore = (Number(message.meta.spam.default.score) || 0).toFixed(2);
                    message.spamTests = message.meta.spam.tests.join(', ');
                }

                message.mailFrom = message.meta.from || '<>';
                message.rcptTo = []
                    .concat(message.meta.to || [])
                    .map(a => a.trim())
                    .filter(a => a);

                message.headers = headers.build();
                message.size = message.headers.length + message.meta.bodySize;
                message.headers = message.headers.toString().replace(/\r/g, '').trim();

                message.messages = message.messages.map((entry, i) => {
                    entry.index = i + 1;

                    if (entry.deferred) {
                        message.hasDeferred = true;
                        entry.label = 'warning';
                        entry.nextAttempt = new Date(entry.deferred.next).toISOString();
                        entry.serverResponse = entry.deferred.response;
                        entry.smtpLog = (entry.deferred.log && entry.deferred.log.length) || false;
                    } else {
                        entry.label = 'success';
                        entry.nextAttempt = 'Whenever possible';
                        entry.serverResponse = 'N/A';
                    }
                    return entry;
                });

                res.render('message', message);
            });
        })
        .catch(next);
});

router.get('/log/:id/:seq', (req, res, next) => {
    handler.fetchMessageData(req.params.id, (err, message) => {
        if (err) {
            return next(err);
        }

        for (let i = 0, len = message.messages.length; i < len; i++) {
            let entry = message.messages[i];
            if (entry.seq === req.params.seq) {
                let transaction = '';
                if (Array.isArray(entry.deferred.log)) {
                    transaction = entry.deferred.log
                        .map(row =>
                            util.format(
                                '%s [%s]: %s',
                                new Date(row.time ? row.time : 0).toISOString(),
                                row.level,
                                row.message.replace(/\n/g, '\n' + ' '.repeat(48))
                            )
                        )
                        .join('\n');
                }
                res.render('log', {
                    id: entry.id,
                    transaction
                });
                return;
            }
        }

        return next(new Error('Log not found'));
    });
});

router.get('/fetch/:id', async (req, res, next) => {
    const { stream, headers } = await handler.getFetchStream(req.params.id);
    for (const name of ['content-type', 'content-disposition']) {
        if (headers.has(name)) {
            res.set(name, headers.get(name));
        }
    }
    stream.on('error', next);
    res.on('close', () => stream.destroy());
    stream.pipe(res);
});

router.get('/find', (req, res, next) => {
    const schema = Joi.object({
        query: Joi.string().max(255).empty(''),
        next: Joi.string().max(100).empty(''),
        previous: Joi.string().max(100).empty(''),
        page: Joi.number().empty('').default(1),
        limit: Joi.number().empty('').min(1).max(200).default(50)
    });

    let result = schema.validate(req.query, {
        abortEarly: false,
        convert: true,
        stripUnknown: true
    });

    if (result.error) {
        if (result.error && result.error.details) {
            result.error.details.forEach(detail => {
                req.flash('danger', detail.message);
            });
        }
        return res.redirect('/');
    }

    let cursorType, cursorValue;

    if (result.value.next) {
        cursorType = 'next';
        cursorValue = result.value.next;
    } else if (result.value.previous) {
        cursorType = 'previous';
        cursorValue = result.value.previous;
    }

    const searchString = SearchString.parse(result.value.query);
    let keys = searchString.getParsedQuery();
    let term = searchString
        .getTextSegments()
        .map(text =>
            (text.text || '')
                .toString()
                .trim()
                .replace(/^[<\s]+|[>\s]+$/g, '')
        )
        .join(' ')
        .trim();

    let query = result.value.query;
    let page = result.value.page;
    let limit = result.value.limit;
    let filter = {};
    let hasQueryKeys = false;

    Object.keys(keys).forEach(key => {
        let fkey = key.toLowerCase().trim();
        if (['from', 'to', 'id', 'message-id'].includes(fkey)) {
            if (fkey === 'message-id') {
                fkey = 'mid';
            }

            filter[fkey] = keys[key]
                .map(val =>
                    (val || '')
                        .toString()
                        .trim()
                        .replace(/^[<\s]+|[>\s]+$/g, '')
                )
                .join(' ')
                .trim();
            hasQueryKeys = true;
        }
        switch (fkey) {
            case 'start': {
                let date = new Date(keys[key].shift());
                if (date.toString() !== 'Invalid Date') {
                    if (!filter.t) {
                        filter.t = {};
                    }
                    filter.t.$gte = date;
                    hasQueryKeys = true;
                }
                break;
            }

            case 'end': {
                let date = new Date(keys[key].shift());
                if (date.toString() !== 'Invalid Date') {
                    if (!filter.t) {
                        filter.t = {};
                    }
                    filter.t.$lte = date;
                    hasQueryKeys = true;
                }
                break;
            }
        }
    });

    if (!hasQueryKeys && !term) {
        return res.redirect('/');
    }

    if (!hasQueryKeys && /^[0-9a-z]{18}(\.[0-9a-z]{3})?$/i.test(term)) {
        return res.redirect('/message/' + term);
    }

    if (term) {
        filter.mid = {
            $regex: escapeRegexStr(term),
            $options: ''
        };
    }

    db.client
        .collection('mids')
        .countDocuments(filter)
        .then(total => {
            let opts = {
                limit,
                query: filter,
                paginatedField: '_id',
                sortAscending: false
            };

            if (cursorType === 'next') {
                opts.next = cursorValue;
            } else if (cursorType === 'previous') {
                opts.previous = cursorValue;
            }

            return MongoPaging.find(db.client.collection('mids'), opts).then(result => {
                if (!result.hasPrevious) {
                    page = 1;
                }

                res.render('message-ids', {
                    query,
                    total,
                    page,
                    limit,
                    previousCursor: result.hasPrevious ? result.previous : false,
                    previousPage: Math.max(page - 1, 1),
                    nextPage: Math.min(page + 1, Math.ceil(total / limit)) || 1,
                    nextCursor: result.hasNext ? result.next : false,
                    results: (result.results || []).map((entry, i) => ({
                        id: entry.id,
                        index: page * limit - limit + i + 1,
                        from: entry.from,
                        to: entry.to,
                        toStr: ((entry.to && entry.to[0]) || '') + (entry.to && entry.to.length > 1 ? ' +' + (entry.to.length - 1) + ' more…' : ''),
                        mid: '<' + entry.mid + '>',
                        time: entry.t.toISOString()
                    }))
                });
            });
        })
        .catch(next);
});

router.get('/send', (req, res) => {
    res.render('send', {
        title: 'Send message'
    });
});

router.post('/send', (req, res, next) => {
    handler.postMessage(req.body.message, (err, message) => {
        if (err) {
            return next(err);
        }
        res.render('message-sent', {
            title: 'Message sent',
            message
        });
    });
});

router.post('/delete', (req, res, next) => {
    handler.deleteMessage(req.body.id, req.body.seq, err => {
        if (err) {
            return next(err);
        }
        return res.redirect('/message/' + req.body.id);
    });
});

router.post('/send-now', (req, res, next) => {
    handler.sendMessages(req.body.id, req.body.seq, err => {
        if (err) {
            return next(err);
        }
        return res.redirect('/message/' + req.body.id);
    });
});

const bulkSchema = Joi.object({
    items: Joi.array()
        .items(
            Joi.object({
                id: Joi.string().hex().max(100).required(),
                seq: Joi.string().hex().max(10).required()
            })
        )
        .min(1)
        .max(1000)
        .required()
});

// runs action on every selected delivery, at most 10 at a time
function bulkRoute(action) {
    return async (req, res) => {
        let result = bulkSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
        if (result.error) {
            return res.status(400).json({ error: result.error.message });
        }

        let items = result.value.items;
        let done = 0;
        let errors = [];
        let next = 0;

        let worker = async () => {
            while (next < items.length) {
                let { id, seq } = items[next++];
                try {
                    await util.promisify(action)(id, seq);
                    done++;
                } catch (err) {
                    errors.push({ id, seq, error: err.message });
                }
            }
        };

        await Promise.all(Array.from({ length: Math.min(10, items.length) }, worker));
        res.json({ done, failed: errors.length, errors });
    };
}

router.post('/bulk-delete', bulkRoute(handler.deleteMessage));

router.post('/bulk-send-now', bulkRoute(handler.sendMessages));

router.get('/blacklist', (req, res, next) => {
    handler.fetchBlacklist((err, list) => {
        if (err) {
            return next(err);
        }

        res.render('blacklist', {
            items: list.map((item, i) => {
                item.index = i + 1;
                item.time = new Date(item.created ? item.created : 0).toISOString();
                return item;
            })
        });
    });
});

router.get('/suppressionlist', (req, res, next) => {
    handler.fetchSuppressionlist((err, list) => {
        if (err) {
            return next(err);
        }

        res.render('suppressionlist', {
            items: list.map((item, i) => {
                item.index = i + 1;
                item.time = new Date(item.created ? item.created : 0).toISOString();
                return item;
            })
        });
    });
});

router.post('/suppressionlist/add', (req, res, next) => {
    let address = (req.body.address || '').toString().trim();
    let domain = (req.body.domain || '').toString().trim();

    if (!address && !domain) {
        req.flash('danger', 'Empty values');
        return res.redirect('/suppressionlist');
    }

    handler.addToSuppressionlist(
        {
            address,
            domain
        },
        (err, message) => {
            if (err) {
                return next(err);
            }

            if (err) {
                req.flash('danger', err.message);
            }

            if (message && message.suppressed) {
                req.flash('success', 'New entry added with id ' + message.suppressed.id);
            }

            res.redirect('/suppressionlist');
        }
    );
});

router.post('/suppressionlist/delete', (req, res, next) => {
    let id = (req.body.id || '').toString().trim();

    if (!id) {
        req.flash('danger', 'Empty values');
        return res.redirect('/suppressionlist');
    }

    handler.deleteFromSuppressionlist(
        {
            id
        },
        (err, message) => {
            if (err) {
                return next(err);
            }

            if (err) {
                req.flash('danger', err.message);
            }

            if (message && message.deleted) {
                req.flash('success', 'Entry deleted with id ' + message.deleted);
            }

            res.redirect('/suppressionlist');
        }
    );
});

router.get('/logout', (req, res, next) => {
    req.session.regenerate(err => {
        if (err) {
            return next(err);
        }
        res.redirect('/');
    });
});

module.exports = router;

function escapeRegexStr(string) {
    let specials = ['-', '[', ']', '/', '{', '}', '(', ')', '*', '+', '?', '.', '\\', '^', '$', '|'];
    return string.replace(RegExp('[' + specials.join('\\') + ']', 'g'), '\\$&');
}
