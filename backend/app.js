const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const path = require('path');
const multer = require('multer');
const session = require('express-session');
const { rateLimit } = require('express-rate-limit');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const PDFDocument = require('pdfkit');
const SQLiteSessionStore = require('./session-store');
const {
    ACADEMIC_YEARS,
    DEPARTMENTS,
    asLocalDateTime,
    dateTimeToEpoch,
    eventIntervalsOverlap,
    getEventLifecycleStatus,
    isValidDate,
    isValidTime,
} = require('./domain');
const { createNotification, listNotifications } = require('./notifications');
const { createRegistrationService, getConfirmedCount } = require('./registration-service');

const SESSION_COOKIE = 'clubhub.sid';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_USN_PATTERN = '^2BU\\d{2}[A-Z]{2}\\d{3}$';
const CLUB_IMAGE_FILENAME_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
const CLUB_IMAGE_PATH_PATTERN = /^\/uploads\/clubs\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
const ORPHAN_CLUB_IMAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function asyncRoute(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function normalizeEmail(email) {
    return email.trim().toLowerCase();
}

function normalizeIndianPhone(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (!/^\+?[0-9\s\-()]+$/.test(trimmed)) {
        throw new HttpError(400, 'Enter a valid Indian mobile number.');
    }
    let digits = trimmed.replace(/[^0-9]/g, '');
    if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
    if (digits.length !== 10 || !/^[6-9]\d{9}$/.test(digits)) {
        throw new HttpError(400, 'Enter a valid 10-digit Indian mobile number.');
    }
    return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
}

function isGmailAddress(email) {
    return email.toLowerCase().endsWith('@gmail.com');
}

function parseUsnPattern(value) {
    try {
        return new RegExp(value, 'i');
    } catch {
        throw new Error('USN_PATTERN must be a valid regular expression.');
    }
}

function validate(schema, input) {
    const result = schema.safeParse(input);
    if (!result.success) {
        const messages = result.error.issues.map(issue => issue.message);
        throw new HttpError(400, messages.join('. '));
    }
    return result.data;
}

function serializeStudent(row) {
    return {
        student_id: row.student_id,
        usn: row.usn,
        email: row.email,
        phone: row.phone ?? null,
        fname: row.fname,
        lname: row.lname,
        full_name: `${row.fname} ${row.lname}`,
        year: row.year,
        branch: row.branch,
        department_code: row.department_code ?? null,
        department_name: row.department_name ?? null,
        account_status: row.account_status,
        has_account: Boolean(row.has_account),
        created_at: row.created_at,
    };
}

function serializePublicEvent(row) {
    const confirmedCount = row.confirmed_count ?? 0;
    return {
        event_id: row.event_id,
        event_name: row.event_name,
        description: row.description,
        category: row.category,
        organizer: row.organizer_email || row.organizer,
        organizer_id: row.organizer_id,
        event_date: row.event_date,
        start_time: row.start_time,
        end_date: row.end_date || row.event_date,
        end_time: row.end_time,
        timezone: row.timezone,
        location: row.location,
        club_id: row.club_id,
        club_name: row.club_name,
        entry_fee: row.entry_fee,
        capacity: row.capacity,
        confirmed_count: confirmedCount,
        available_slots: Math.max(0, row.capacity - confirmedCount),
        waitlist_count: row.waitlist_count ?? 0,
        registration_opens_at: row.registration_opens_at,
        registration_closes_at: row.registration_closes_at,
        status: row.status,
        lifecycle_status: getEventLifecycleStatus(row, confirmedCount),
    };
}

function createApp({ db, sessionSecret = process.env.SESSION_SECRET, usnPattern = process.env.USN_PATTERN || DEFAULT_USN_PATTERN, production = process.env.NODE_ENV === 'production' } = {}) {
    if (!db) throw new Error('A SQLite database connection is required.');
    if (production && (!sessionSecret || sessionSecret.length < 32)) {
        throw new Error('SESSION_SECRET must contain at least 32 characters in production.');
    }

    const app = express();
    const registrationService = createRegistrationService(db);
    const clubImageDirectory = path.join(__dirname, 'uploads', 'clubs');
    const galleryImageDirectory = path.join(__dirname, 'uploads', 'gallery');
    fs.mkdirSync(galleryImageDirectory, { recursive: true });
    const clubImageUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 5 * 1024 * 1024, files: 1 },
        fileFilter: (_req, file, callback) => {
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
                return callback(new HttpError(400, 'Upload a JPEG, PNG, or WebP image.'));
            }
            callback(null, true);
        },
    });
    const galleryImageUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 10 * 1024 * 1024, files: 10 },
        fileFilter: (_req, file, callback) => {
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
                return callback(new HttpError(400, 'Upload JPEG, PNG, or WebP images.'));
            }
            callback(null, true);
        },
    });
    const usnRegex = parseUsnPattern(usnPattern);
    const effectiveSessionSecret = sessionSecret || crypto.randomBytes(32).toString('hex');
    const sessionStore = new SQLiteSessionStore(db);

    app.disable('x-powered-by');
    if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                baseUri: ["'self'"],
                connectSrc: ["'self'"],
                fontSrc: ["'self'", 'data:'],
                formAction: ["'self'"],
                frameAncestors: ["'none'"],
                imgSrc: ["'self'", 'data:', 'https://images.unsplash.com'],
                objectSrc: ["'none'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
            },
        },
        crossOriginEmbedderPolicy: false,
        referrerPolicy: { policy: 'no-referrer' },
    }));
    app.use(express.json({ limit: '16kb' }));
    app.use(express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 50 }));
    app.use(session({
        name: SESSION_COOKIE,
        secret: effectiveSessionSecret,
        store: sessionStore,
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            sameSite: 'strict',
            secure: production,
            maxAge: SESSION_TTL_MS,
            path: '/',
        },
    }));
    app.use('/uploads/clubs', express.static(clubImageDirectory, {
        fallthrough: false,
        immutable: true,
        maxAge: production ? '1h' : 0,
    }));
    app.use('/uploads/gallery', express.static(galleryImageDirectory, {
        fallthrough: false,
        maxAge: production ? '1h' : 0,
    }));

    const authLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 10,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        message: { error: 'Too many attempts. Please wait and try again.' },
    });

    const emailSchema = z.string().trim().email('Enter a valid email address.')
        .max(254, 'Email address is too long.')
        .refine(isGmailAddress, 'Use a Gmail address.');
    const passwordSchema = z.string()
        .min(12, 'Password must be at least 12 characters.')
        .max(128, 'Password must be no more than 128 characters.')
        .refine(value => /[a-z]/.test(value), 'Password must include a lowercase letter.')
        .refine(value => /[A-Z]/.test(value), 'Password must include an uppercase letter.')
        .refine(value => /\d/.test(value), 'Password must include a number.');
    const usnSchema = z.string().trim().toUpperCase().min(1, 'USN is required.')
        .max(30, 'USN is too long.')
        .refine(value => usnRegex.test(value), 'USN does not match the configured university format.');
    const nameSchema = z.string().trim().min(1, 'This field is required.').max(60, 'Name must be 60 characters or fewer.');
    const phoneSchema = z.string().transform((value, ctx) => {
        try {
            return normalizeIndianPhone(value);
        } catch (error) {
            ctx.addIssue({ code: 'custom', message: error.message });
            return z.NEVER;
        }
    }).nullable().optional();
    const departmentSchema = z.enum(DEPARTMENTS.map(item => item.department_code));
    const yearSchema = z.coerce.number().int().min(1).max(4);
    const registrationSchema = z.object({
        event_id: z.coerce.number().int().positive(),
        allow_conflicts: z.boolean().optional().default(false),
        entry_fee: z.coerce.number().finite().min(0).max(100000).optional(),
    });
    const clubImagePathSchema = z.union([
        z.string().regex(CLUB_IMAGE_PATH_PATTERN),
        z.null(),
    ]).optional();
    const clubSchema = z.object({
        club_name: z.string().trim().min(1, 'Enter a club name.').max(100),
        description: z.string().trim().min(1, 'Enter a club description.').max(5000),
        category: z.string().trim().min(1, 'Choose a club category.').max(80),
        founding_year: z.union([z.coerce.number().int().min(1800).max(new Date().getFullYear()), z.null()]).optional(),
        founder_name: z.string().trim().max(120).optional(),
        president_name: z.string().trim().min(1, 'Enter the current president name.').max(120),
        president_email: z.string().trim().email('Enter a valid president email.').max(254),
        president_phone: z.string().trim().min(5, 'Enter a president phone number.').max(30),
        mission: z.string().trim().max(5000).optional(),
        contact_email: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
        contact_phone: z.string().trim().max(30).optional(),
        logo_path: clubImagePathSchema,
        banner_path: clubImagePathSchema,
    });
    const localDateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/)
        .refine(value => isValidDate(value.slice(0, 10)) && isValidTime(value.slice(11)), 'Use a valid local date and time.');
    const eventSchema = z.object({
        event_name: z.string().trim().min(1).max(120),
        event_date: z.string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid event date.')
            .refine(value => {
                const [year, month, day] = value.split('-').map(Number);
                const parsed = new Date(Date.UTC(year, month - 1, day));
                return parsed.getUTCFullYear() === year
                    && parsed.getUTCMonth() === month - 1
                    && parsed.getUTCDate() === day;
            }, 'Use a valid calendar date.'),
        location: z.string().trim().min(1).max(120),
        club_id: z.coerce.number().int().positive(),
        description: z.string().trim().max(5000).optional(),
        category: z.enum(['Workshop', 'Seminar', 'Cultural', 'Sports', 'Competition', 'Fest', 'Other']).optional(),
        organizer: z.string().trim().max(120).optional(),
        organizer_id: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
        end_date: z.string().optional(),
        start_time: z.string().optional(),
        end_time: z.string().optional(),
        timezone: z.string().trim().min(1).max(80).optional(),
        entry_fee: z.coerce.number().finite().min(0).max(10000000)
            .refine(value => Math.round(value * 100) === value * 100, 'Entry fee can have at most two decimal places.').optional(),
        capacity: z.coerce.number().int().min(1).max(1000000).optional(),
        registration_opens_at: localDateTimeSchema.nullable().optional(),
        registration_closes_at: localDateTimeSchema.nullable().optional(),
        status: z.enum(['draft', 'published']).optional(),
    });

    function normalizeEvent(body, existing = null) {
        const values = validate(eventSchema, body);
        const eventDate = values.event_date;
        const startTime = values.start_time ?? existing?.start_time ?? '09:00';
        const endDate = values.end_date ?? (
            existing?.end_date === existing?.event_date ? eventDate : existing?.end_date ?? eventDate
        );
        const endTime = values.end_time ?? existing?.end_time ?? '10:00';
        const timezone = values.timezone ?? existing?.timezone ?? 'Asia/Kolkata';
        const registrationOpensAt = Object.hasOwn(values, 'registration_opens_at')
            ? values.registration_opens_at
            : existing?.registration_opens_at ?? null;
        const registrationClosesAt = Object.hasOwn(values, 'registration_closes_at')
            ? values.registration_closes_at
            : existing?.registration_closes_at ?? null;
        if (!isValidDate(endDate) || !isValidTime(startTime) || !isValidTime(endTime)) {
            throw new HttpError(400, 'Enter a valid event end date and time.');
        }
        let eventStart;
        let eventEnd;
        try {
            eventStart = dateTimeToEpoch(asLocalDateTime(eventDate, startTime), timezone);
            eventEnd = dateTimeToEpoch(asLocalDateTime(endDate, endTime), timezone);
            if (registrationOpensAt) dateTimeToEpoch(registrationOpensAt, timezone);
            if (registrationClosesAt) dateTimeToEpoch(registrationClosesAt, timezone);
        } catch {
            throw new HttpError(400, 'The schedule contains a local time that is invalid for its timezone.');
        }
        if (eventEnd <= eventStart) {
            throw new HttpError(400, 'The event end must be after its start.');
        }
        if (registrationOpensAt && registrationClosesAt
            && dateTimeToEpoch(registrationOpensAt, timezone) >= dateTimeToEpoch(registrationClosesAt, timezone)) {
            throw new HttpError(400, 'Registration must close after it opens.');
        }
        const organizerId = Object.hasOwn(values, 'organizer_id') ? values.organizer_id : existing?.organizer_id ?? null;
        let organizerName = values.organizer ?? existing?.organizer ?? '';
        if (organizerId !== null) {
            const organizerAccount = db.prepare(`
                SELECT email, club_id, account_role FROM ADMINS WHERE admin_id = ?
            `).get(organizerId);
            if (!organizerAccount || organizerAccount.account_role !== 'organizer' || organizerAccount.club_id !== values.club_id) {
                throw new HttpError(400, 'Choose an event organizer assigned to the selected club.');
            }
            organizerName = organizerAccount.email;
        }
        return {
            event_name: values.event_name,
            event_date: eventDate,
            end_date: endDate,
            start_time: startTime,
            end_time: endTime,
            timezone,
            location: values.location,
            club_id: values.club_id,
            description: values.description ?? existing?.description ?? '',
            category: values.category ?? existing?.category ?? 'Other',
            organizer: organizerName,
            organizer_id: organizerId,
            entry_fee: values.entry_fee ?? existing?.entry_fee ?? 0,
            capacity: values.capacity ?? existing?.capacity ?? 100,
            registration_opens_at: registrationOpensAt,
            registration_closes_at: registrationClosesAt,
            status: values.status ?? existing?.status ?? 'published',
        };
    }

    function audit(actor, action, resourceType, resourceId, details = null) {
        db.prepare(`
            INSERT INTO AUDIT_LOGS (actor_id, actor_role, action, resource_type, resource_id, details)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(actor.id, actor.role, action, resourceType, resourceId == null ? null : String(resourceId), details);
    }

    function sessionRegenerate(req) {
        return new Promise((resolve, reject) => {
            req.session.regenerate(error => error ? reject(error) : resolve());
        });
    }

    function sessionSave(req) {
        return new Promise((resolve, reject) => {
            req.session.save(error => error ? reject(error) : resolve());
        });
    }

    function sessionDestroy(req) {
        return new Promise((resolve, reject) => {
            req.session.destroy(error => error ? reject(error) : resolve());
        });
    }

    function establishSession(req, user) {
        return sessionRegenerate(req).then(() => {
            req.session.user = user;
            req.session.csrfToken = crypto.randomBytes(32).toString('hex');
            return sessionSave(req);
        });
    }

    function requireCsrf(req, res, next) {
        const supplied = req.get('x-csrf-token') || '';
        const expected = req.session.csrfToken || '';
        const suppliedBuffer = Buffer.from(supplied);
        const expectedBuffer = Buffer.from(expected);
        if (!supplied || suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
            return next(new HttpError(403, 'Your session has expired. Refresh the page and try again.'));
        }
        next();
    }

    function requireAuth(role) {
        return asyncRoute(async (req, res, next) => {
            const user = req.session.user;
            if (!user || (role && user.role !== role)) throw new HttpError(401, 'Please sign in to continue.');

            if (user.role === 'student') {
                const student = db.prepare('SELECT account_status FROM STUDENT WHERE student_id = ? AND password_hash IS NOT NULL').get(user.id);
                if (!student || student.account_status !== 'active') {
                    await sessionDestroy(req);
                    res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: production, path: '/' });
                    throw new HttpError(401, 'This student account is unavailable. Please contact an administrator.');
                }
            } else {
                const admin = db.prepare('SELECT admin_id, account_role, club_id FROM ADMINS WHERE admin_id = ?').get(user.id);
                if (!admin || admin.account_role !== user.role) {
                    await sessionDestroy(req);
                    res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: production, path: '/' });
                    throw new HttpError(401, 'This administrator account is unavailable.');
                }
                user.club_id = admin.club_id;
            }
            next();
        });
    }

    const requireStudent = requireAuth('student');
    const requireAdmin = requireAuth('admin');
    const requireOrganizer = requireAuth('organizer');
    const requireEventManager = asyncRoute(async (req, res, next) => {
        const user = req.session.user;
        if (!user || !['admin', 'organizer'].includes(user.role)) throw new HttpError(401, 'Please sign in to continue.');
        return requireAuth(user.role)(req, res, next);
    });

    app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

    app.get('/api/auth/csrf', (req, res, next) => {
        if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
        req.session.save(error => {
            if (error) return next(error);
            res.set('Cache-Control', 'no-store');
            res.json({ csrfToken: req.session.csrfToken });
        });
    });

    app.get('/api/auth/me', (req, res) => {
        const user = req.session.user;
        if (!user) return res.json({ user: null });
        if (user.role === 'admin' || user.role === 'organizer') {
            const account = db.prepare(`
                SELECT admin_id, email, account_role, club_id FROM ADMINS WHERE admin_id = ?
            `).get(user.id);
            if (!account || account.account_role !== user.role) return res.json({ user: null });
            return res.json({
                user: {
                    role: account.account_role,
                    id: account.admin_id,
                    email: account.email,
                    club_id: account.club_id,
                },
            });
        }
        const student = db.prepare(`
            SELECT student_id, usn, email, fname, lname, year, branch
            FROM STUDENT WHERE student_id = ? AND account_status = 'active' AND password_hash IS NOT NULL
        `).get(user.id);
        if (!student) return res.json({ user: null });
        return res.json({
            user: {
                role: 'student',
                id: student.student_id,
                usn: student.usn,
                email: student.email,
                full_name: `${student.fname} ${student.lname}`,
            },
        });
    });

    app.post('/api/auth/student/register', authLimiter, requireCsrf, asyncRoute(async (req, res) => {
        const body = validate(z.object({
            usn: usnSchema,
            full_name: z.string().trim().min(2, 'Enter your full name.').max(120, 'Name must be 120 characters or fewer.'),
            email: emailSchema,
            phone: z.string(),
            password: passwordSchema,
            password_confirmation: z.string(),
            year: yearSchema,
            department_code: departmentSchema,
        }).refine(data => data.password === data.password_confirmation, {
            message: 'Passwords do not match.',
            path: ['password_confirmation'],
        }), req.body);
        const email = normalizeEmail(body.email);
        const phone = normalizeIndianPhone(body.phone);
        const nameParts = body.full_name.split(/\s+/);
        const fname = nameParts.shift();
        const lname = nameParts.join(' ') || fname;
        const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
        const passwordHash = await bcrypt.hash(body.password, 12);
        const result = db.prepare(`
            INSERT INTO STUDENT (fname, lname, year, branch, department_code, usn, email, phone, password_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(fname, lname, body.year, department.department_name, body.department_code, body.usn, email, phone, passwordHash);
        const studentId = Number(result.lastInsertRowid);
        const user = { id: studentId, role: 'student' };
        audit(user, 'student.register', 'student', studentId);
        await establishSession(req, user);
        res.status(201).json({ user: { id: studentId, role: 'student', usn: body.usn, email, full_name: body.full_name } });
    }));

    app.post('/api/auth/student/login', authLimiter, requireCsrf, asyncRoute(async (req, res) => {
        const body = validate(z.object({
            usn: z.string().trim().min(1).max(30),
            password: z.string().min(1).max(128),
        }), req.body);
        const usn = body.usn.toUpperCase();
        const row = db.prepare(`
            SELECT student_id, usn, email, fname, lname, password_hash, account_status
            FROM STUDENT WHERE usn = ? COLLATE NOCASE
        `).get(usn);
        if (!row || !row.password_hash || row.account_status !== 'active' || !await bcrypt.compare(body.password, row.password_hash)) {
            throw new HttpError(401, 'Invalid USN or password.');
        }
        const user = { id: row.student_id, role: 'student' };
        audit(user, 'student.login', 'student', row.student_id);
        await establishSession(req, user);
        res.json({ user: { id: row.student_id, role: 'student', usn: row.usn, email: row.email, full_name: `${row.fname} ${row.lname}` } });
    }));

    app.post('/api/auth/admin/login', authLimiter, requireCsrf, asyncRoute(async (req, res) => {
        const body = validate(z.object({ email: emailSchema, password: z.string().min(1).max(128) }), req.body);
        const email = normalizeEmail(body.email);
        const admin = db.prepare('SELECT admin_id, email, password_hash, account_role, club_id FROM ADMINS WHERE email = ? COLLATE NOCASE').get(email);
        if (!admin || !await bcrypt.compare(body.password, admin.password_hash)) {
            throw new HttpError(401, 'Invalid email or password.');
        }
        const user = { id: admin.admin_id, role: admin.account_role, email: admin.email, club_id: admin.club_id };
        audit(user, `${user.role}.login`, user.role, admin.admin_id);
        await establishSession(req, user);
        res.json({ user: { id: admin.admin_id, role: admin.account_role, email: admin.email, club_id: admin.club_id } });
    }));

    app.post('/api/auth/logout', requireCsrf, asyncRoute(async (req, res) => {
        const user = req.session.user;
        if (user) audit(user, `${user.role}.logout`, user.role, user.id);
        await sessionDestroy(req);
        res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: production, path: '/' });
        res.status(204).end();
    }));

    const publicClubQuery = `
        SELECT c.*,
            (SELECT COUNT(*) FROM CLUB_MEMBERSHIPS m
             WHERE m.club_id = c.club_id AND m.status = 'active') AS active_member_count,
            (SELECT COUNT(*) FROM EVENT e
             WHERE e.club_id = c.club_id AND e.status != 'draft') AS event_count,
            EXISTS (
                SELECT 1 FROM EVENT e
                WHERE e.club_id = c.club_id AND e.status = 'published' AND e.event_date >= date('now')
            ) AS has_upcoming_events
        FROM CLUB c ORDER BY c.club_name COLLATE NOCASE
    `;
    const publicEventsQuery = `
        SELECT e.*, c.club_name, event_organizer.email AS organizer_email,
            (SELECT COUNT(*) FROM REGISTRATION r
             WHERE r.event_id = e.event_id AND r.status IN ('confirmed', 'promotion_pending')) AS confirmed_count,
            (SELECT COUNT(*) FROM REGISTRATION r
             WHERE r.event_id = e.event_id AND r.status = 'waitlisted') AS waitlist_count
        FROM EVENT e JOIN CLUB c ON c.club_id = e.club_id
        LEFT JOIN ADMINS event_organizer ON event_organizer.admin_id = e.organizer_id
    `;
    function processOpenEventAnnouncements(now = new Date()) {
        const events = db.prepare(`
            SELECT e.*, c.club_name,
                (SELECT COUNT(*) FROM REGISTRATION r
                 WHERE r.event_id = e.event_id AND r.status IN ('confirmed', 'promotion_pending')) AS confirmed_count
            FROM EVENT e JOIN CLUB c ON c.club_id = e.club_id
        `).all();
        for (const event of events) {
            const lifecycle = getEventLifecycleStatus(event, event.confirmed_count, now);
            const registrationOpen = ['registration_open', 'full'].includes(lifecycle);
            const update = db.transaction(() => {
                const state = db.prepare('SELECT registration_open, occurrence FROM EVENT_NOTIFICATION_STATE WHERE event_id = ?')
                    .get(event.event_id);
                if (!registrationOpen) {
                    if (state?.registration_open) {
                        db.prepare(`
                            UPDATE EVENT_NOTIFICATION_STATE
                            SET registration_open = 0, updated_at = CURRENT_TIMESTAMP
                            WHERE event_id = ?
                        `).run(event.event_id);
                    } else if (!state) {
                        db.prepare(`
                            INSERT INTO EVENT_NOTIFICATION_STATE (event_id, registration_open, occurrence)
                            VALUES (?, 0, 0)
                        `).run(event.event_id);
                    }
                    return;
                }
                if (state?.registration_open) return;
                const occurrence = (state?.occurrence ?? 0) + 1;
                db.prepare(`
                    INSERT INTO EVENT_NOTIFICATION_STATE (event_id, registration_open, occurrence)
                    VALUES (?, 1, ?)
                    ON CONFLICT(event_id) DO UPDATE SET registration_open = 1, occurrence = excluded.occurrence,
                        updated_at = CURRENT_TIMESTAMP
                `).run(event.event_id, occurrence);
                const students = db.prepare(`
                    SELECT s.student_id,
                        EXISTS (
                            SELECT 1 FROM CLUB_MEMBERSHIPS m
                            WHERE m.student_id = s.student_id AND m.club_id = ? AND m.status = 'active'
                        ) AS is_member
                    FROM STUDENT s
                    WHERE s.account_status = 'active' AND s.password_hash IS NOT NULL
                `).all(event.club_id);
                for (const student of students) {
                    const availability = lifecycle === 'full' ? 'The event is full; join the waitlist.' : 'Registrations are now open.';
                    createNotification(db, {
                        recipientRole: 'student',
                        recipientId: student.student_id,
                        type: 'event_announcement',
                        category: 'event_announcements',
                        message: student.is_member
                            ? `${event.club_name} is organizing ${event.event_name}! ${availability} Secure your spot.`
                            : `New campus event: ${event.event_name} by ${event.club_name}. ${availability}`,
                        eventId: event.event_id,
                        clubId: event.club_id,
                        link: `/events/${event.event_id}`,
                        dedupeKey: `event-opening:${event.event_id}:${occurrence}:${student.student_id}`,
                    });
                }
            });
            update.immediate();
        }
    }

    function processDueEventReminders(now = new Date()) {
        const registrations = db.prepare(`
            SELECT r.reg_id, r.student_id, e.event_id, e.event_name, e.event_date, e.start_time, e.timezone
            FROM REGISTRATION r
            JOIN EVENT e ON e.event_id = r.event_id
            JOIN STUDENT s ON s.student_id = r.student_id
            WHERE r.status = 'confirmed' AND e.status = 'published'
              AND s.account_status = 'active' AND s.password_hash IS NOT NULL
        `).all();
        const nowEpoch = now.getTime();
        for (const registration of registrations) {
            const eventStart = dateTimeToEpoch(
                asLocalDateTime(registration.event_date, registration.start_time),
                registration.timezone || 'Asia/Kolkata',
            );
            if (eventStart <= nowEpoch || eventStart - nowEpoch > 24 * 60 * 60 * 1000) continue;
            const startTime = new Intl.DateTimeFormat('en-IN', {
                timeZone: registration.timezone || 'Asia/Kolkata',
                hour: 'numeric',
                minute: '2-digit',
            }).format(new Date(eventStart));
            createNotification(db, {
                recipientRole: 'student',
                recipientId: registration.student_id,
                type: 'event_reminder',
                category: 'event_announcements',
                message: `Reminder: ${registration.event_name} begins soon at ${startTime}.`,
                eventId: registration.event_id,
                link: `/events/${registration.event_id}`,
                dedupeKey: `event-reminder:${registration.reg_id}`,
            });
        }
    }

    app.get(['/api/public/clubs', '/api/clubs'], (req, res) => {
        res.json(db.prepare(publicClubQuery).all());
    });
    app.get(['/api/public/clubs/:id', '/api/clubs/:id'], (req, res, next) => {
        const club = db.prepare(`
            SELECT c.*,
                (SELECT COUNT(*) FROM CLUB_MEMBERSHIPS m
                 WHERE m.club_id = c.club_id AND m.status = 'active') AS active_member_count,
                (SELECT COUNT(*) FROM EVENT e
                 WHERE e.club_id = c.club_id AND e.status != 'draft') AS event_count,
                EXISTS (
                    SELECT 1 FROM EVENT e
                    WHERE e.club_id = c.club_id AND e.status = 'published' AND e.event_date >= date('now')
                ) AS has_upcoming_events
            FROM CLUB c WHERE c.club_id = ?
        `).get(req.params.id);
        if (!club) return next(new HttpError(404, 'Club not found.'));
        const isMember = req.session.user?.role === 'student'
            ? Boolean(db.prepare(`
                SELECT 1 FROM CLUB_MEMBERSHIPS
                WHERE student_id = ? AND club_id = ? AND status = 'active'
            `).get(req.session.user.id, club.club_id))
            : false;
        const events = db.prepare(`${publicEventsQuery} WHERE e.club_id = ? AND e.status != 'draft' ORDER BY e.event_date, e.start_time, e.event_id`)
            .all(club.club_id).map(serializePublicEvent);
        res.json({ ...club, is_member: isMember, events });
    });
    app.get(['/api/public/events', '/api/events'], (req, res) => {
        registrationService.processExpiredPromotions();
        processOpenEventAnnouncements();
        res.json(db.prepare(`${publicEventsQuery} WHERE e.status != 'draft' ORDER BY e.event_date, e.start_time, e.event_id`).all().map(serializePublicEvent));
    });
    app.get(['/api/public/events/:id', '/api/events/:id'], (req, res, next) => {
        processOpenEventAnnouncements();
        const event = db.prepare(`${publicEventsQuery} WHERE e.event_id = ? AND e.status != 'draft'`).get(req.params.id);
        if (!event) return next(new HttpError(404, 'Event not found.'));
        res.json(serializePublicEvent(event));
    });
    app.get('/api/public/clubs/:id/albums', (req, res, next) => {
        const club = db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!club) return next(new HttpError(404, 'Club not found.'));
        const albums = db.prepare(`
            SELECT a.*, e.event_name, e.event_date,
                (SELECT COUNT(*) FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id) AS image_count,
                COALESCE((SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.image_id = a.cover_image_id),
                         (SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id ORDER BY gi.display_order, gi.image_id LIMIT 1)) AS cover_path
            FROM GALLERY_ALBUM a LEFT JOIN EVENT e ON e.event_id = a.event_id
            WHERE a.club_id = ? AND a.publication_status = 'published'
            ORDER BY COALESCE(e.event_date, a.created_at) DESC, a.created_at DESC
        `).all(club.club_id);
        res.json(albums);
    });
    app.get('/api/public/events/:id/albums', (req, res, next) => {
        const event = db.prepare('SELECT event_id FROM EVENT WHERE event_id = ?').get(req.params.id);
        if (!event) return next(new HttpError(404, 'Event not found.'));
        res.json(db.prepare(`
            SELECT a.*, (SELECT COUNT(*) FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id) AS image_count,
                COALESCE((SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.image_id = a.cover_image_id),
                         (SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id ORDER BY gi.display_order, gi.image_id LIMIT 1)) AS cover_path
            FROM GALLERY_ALBUM a WHERE a.event_id = ? AND a.publication_status = 'published'
            ORDER BY a.created_at DESC
        `).all(event.event_id));
    });
    app.get('/api/public/albums/:id', (req, res, next) => {
        const album = db.prepare(`
            SELECT a.*, e.event_name, e.event_date
            FROM GALLERY_ALBUM a LEFT JOIN EVENT e ON e.event_id = a.event_id
            WHERE a.album_id = ? AND a.publication_status = 'published'
        `).get(req.params.id);
        if (!album) return next(new HttpError(404, 'Album not found.'));
        const images = db.prepare(`
            SELECT image_id, album_id, image_path, thumbnail_path, caption, display_order
            FROM GALLERY_IMAGE WHERE album_id = ? ORDER BY display_order, image_id
        `).all(album.album_id);
        res.json({ album, images });
    });
    app.get('/api/public/config', (_req, res) => {
        res.json({ usn_pattern: usnRegex.source, academic_years: ACADEMIC_YEARS, departments: DEPARTMENTS });
    });
    app.get('/api/public/stats', (req, res) => {
        res.json({
            students: db.prepare('SELECT COUNT(*) AS count FROM STUDENT').get().count,
            clubs: db.prepare('SELECT COUNT(*) AS count FROM CLUB').get().count,
            events: db.prepare('SELECT COUNT(*) AS count FROM EVENT').get().count,
        });
    });

    app.get('/api/student/profile', requireStudent, (req, res, next) => {
        const student = db.prepare(`
            SELECT s.student_id, s.usn, s.email, s.fname, s.lname, s.year, s.branch,
                s.department_code, d.department_name, s.phone, s.account_status,
                (s.password_hash IS NOT NULL) AS has_account, s.created_at
            FROM STUDENT s LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE s.student_id = ? AND s.account_status = 'active'
        `).get(req.session.user.id);
        if (!student) return next(new HttpError(404, 'Student profile not found.'));
        res.json(serializeStudent(student));
    });

    app.patch('/api/student/profile', requireStudent, requireCsrf, (req, res, next) => {
        try {
            const body = validate(z.object({
                full_name: z.string().trim().min(2).max(120),
                email: emailSchema,
                year: yearSchema,
                department_code: departmentSchema,
            }).strict(), req.body);
            const names = body.full_name.split(/\s+/);
            const fname = names.shift();
            const lname = names.join(' ') || fname;
            const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
            db.prepare(`
                UPDATE STUDENT SET fname = ?, lname = ?, email = ?, year = ?, branch = ?, department_code = ?, updated_at = CURRENT_TIMESTAMP
                WHERE student_id = ? AND account_status = 'active'
            `).run(fname, lname, normalizeEmail(body.email), body.year, department.department_name, body.department_code, req.session.user.id);
            audit(req.session.user, 'student.profile.update', 'student', req.session.user.id);
            const updated = db.prepare(`
                SELECT s.student_id, s.usn, s.email, s.fname, s.lname, s.year, s.branch,
                    s.department_code, d.department_name, s.phone, s.account_status,
                    (s.password_hash IS NOT NULL) AS has_account, s.created_at
                FROM STUDENT s LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
                WHERE s.student_id = ?
            `).get(req.session.user.id);
            res.json(serializeStudent(updated));
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/student/memberships', requireStudent, (req, res) => {
        const memberships = db.prepare(`
            SELECT m.membership_id, m.club_id, c.club_name, m.designation, m.status, m.joined_at
            FROM CLUB_MEMBERSHIPS m JOIN CLUB c ON c.club_id = m.club_id
            WHERE m.student_id = ? ORDER BY m.joined_at DESC, m.membership_id DESC
        `).all(req.session.user.id);
        res.json(memberships);
    });
    app.post('/api/student/clubs/:clubId/membership', requireStudent, requireCsrf, (req, res, next) => {
        const clubId = Number(req.params.clubId);
        if (!Number.isSafeInteger(clubId) || clubId <= 0) return next(new HttpError(400, 'Choose a valid club.'));
        const club = db.prepare('SELECT club_id, club_name FROM CLUB WHERE club_id = ?').get(clubId);
        if (!club) return next(new HttpError(404, 'Club not found.'));
        try {
            const result = db.prepare(`
                INSERT INTO CLUB_MEMBERSHIPS (student_id, club_id) VALUES (?, ?)
            `).run(req.session.user.id, clubId);
            const membershipId = Number(result.lastInsertRowid);
            audit(req.session.user, 'student.club.join', 'club_membership', membershipId);
            createNotification(db, {
                recipientRole: 'student',
                recipientId: req.session.user.id,
                type: 'club_joined',
                category: 'club_updates',
                message: `Welcome to ${club.club_name}!`,
                clubId,
                link: `/clubs/${clubId}`,
                dedupeKey: `club-joined:${membershipId}`,
            });
            res.status(201).json({ membership_id: membershipId, club_id: clubId, status: 'active' });
        } catch (error) {
            if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
                return next(new HttpError(409, 'You are already an active member of this club.'));
            }
            next(error);
        }
    });
    app.delete('/api/student/clubs/:clubId/membership', requireStudent, requireCsrf, (req, res, next) => {
        const clubId = Number(req.params.clubId);
        const result = db.prepare(`
            UPDATE CLUB_MEMBERSHIPS SET status = 'left', updated_at = CURRENT_TIMESTAMP
            WHERE student_id = ? AND club_id = ? AND status = 'active'
        `).run(req.session.user.id, clubId);
        if (!result.changes) return next(new HttpError(404, 'Active club membership not found.'));
        audit(req.session.user, 'student.club.leave', 'club', clubId);
        res.status(204).end();
    });

    app.get('/api/student/registrations', requireStudent, (req, res) => {
        registrationService.processExpiredPromotions();
        const rows = db.prepare(`
            SELECT r.reg_id, r.event_id, r.entry_fee, r.status, r.waitlist_position,
                r.promotion_expires_at, r.created_at, e.event_name, e.event_date, e.start_time,
                e.end_date, e.end_time, e.timezone, e.location, e.capacity, c.club_name
            FROM REGISTRATION r
            JOIN EVENT e ON e.event_id = r.event_id
            JOIN CLUB c ON c.club_id = e.club_id
            WHERE r.student_id = ?
            ORDER BY e.event_date DESC, r.reg_id DESC
        `).all(req.session.user.id);
        res.json(rows);
    });

    app.post('/api/student/registrations', requireStudent, requireCsrf, (req, res, next) => {
        try {
            const body = validate(registrationSchema, req.body);
            registrationService.processExpiredPromotions();
            const result = registrationService.register({
                studentId: req.session.user.id,
                eventId: body.event_id,
                allowConflicts: body.allow_conflicts,
            });
            if (result.conflict) {
                return res.status(409).json({
                    error: 'This event overlaps with another event you are registered for.',
                    code: 'SCHEDULE_CONFLICT',
                    conflicts: result.conflicts,
                });
            }
            audit(req.session.user, 'student.registration.create', 'registration', result.registrationId, JSON.stringify({
                status: result.status,
                waitlist_position: result.position,
            }));
            res.status(201).json({
                reg_id: result.registrationId,
                status: result.status,
                waitlist_position: result.position,
            });
        } catch (error) {
            next(error);
        }
    });

    app.delete('/api/student/registrations/:id', requireStudent, requireCsrf, (req, res, next) => {
        try {
            registrationService.cancel({
                studentId: req.session.user.id,
                registrationId: Number(req.params.id),
                actor: req.session.user,
            });
            res.status(204).end();
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/student/registrations/:id/confirm', requireStudent, requireCsrf, (req, res, next) => {
        try {
            registrationService.processExpiredPromotions();
            const registration = registrationService.confirmPromotion({
                studentId: req.session.user.id,
                registrationId: Number(req.params.id),
            });
            audit(req.session.user, 'student.registration.promotion.confirm', 'registration', registration.reg_id);
            res.json({ status: 'confirmed' });
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/admin/dashboard', requireAdmin, (req, res) => {
        const count = table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
        const activity = db.prepare(`
            SELECT audit_id, actor_role, action, resource_type, resource_id, created_at
            FROM AUDIT_LOGS ORDER BY audit_id DESC LIMIT 10
        `).all();
        const registrationsByEvent = db.prepare(`
            SELECT e.event_name AS label, COUNT(r.reg_id) AS registrations
            FROM EVENT e LEFT JOIN REGISTRATION r
              ON r.event_id = e.event_id AND r.status IN ('confirmed', 'promotion_pending')
            GROUP BY e.event_id ORDER BY registrations DESC, e.event_date LIMIT 8
        `).all();
        const studentsByDepartment = db.prepare(`
            SELECT COALESCE(d.department_name, 'Unspecified (legacy)') AS label, COUNT(*) AS students
            FROM STUDENT s LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            GROUP BY s.department_code ORDER BY students DESC, label
        `).all();
        const studentsByYear = db.prepare(`
            SELECT year, COUNT(*) AS students FROM STUDENT GROUP BY year ORDER BY year
        `).all();
        const eventCounts = db.prepare(`
            SELECT status, COUNT(*) AS count FROM EVENT GROUP BY status ORDER BY status
        `).all();
        const waitlistStats = db.prepare(`
            SELECT COUNT(*) AS waitlisted FROM REGISTRATION WHERE status = 'waitlisted'
        `).get();
        const conflictCount = db.prepare(`
            SELECT COUNT(*) AS count FROM SCHEDULE_CONFLICTS WHERE decision != 'resolved'
        `).get().count;
        const clubMemberships = db.prepare(`
            SELECT c.club_name AS label, COUNT(m.membership_id) AS members
            FROM CLUB c LEFT JOIN CLUB_MEMBERSHIPS m
              ON m.club_id = c.club_id AND m.status = 'active'
            GROUP BY c.club_id ORDER BY members DESC, c.club_name
        `).all();
        const activeMembershipCount = db.prepare(`
            SELECT COUNT(*) AS count FROM CLUB_MEMBERSHIPS WHERE status = 'active'
        `).get().count;
        const studentsWithoutMembership = db.prepare(`
            SELECT COUNT(*) AS count FROM STUDENT s
            WHERE NOT EXISTS (
                SELECT 1 FROM CLUB_MEMBERSHIPS m
                WHERE m.student_id = s.student_id AND m.status = 'active'
            )
        `).get().count;
        res.json({
            students: count('STUDENT'),
            clubs: count('CLUB'),
            events: count('EVENT'),
            registrations: count('REGISTRATION'),
            registrations_by_event: registrationsByEvent,
            recent_activity: activity,
            students_by_department: studentsByDepartment,
            students_by_year: studentsByYear,
            event_counts: eventCounts,
            waitlisted: waitlistStats.waitlisted,
            scheduling_conflicts: conflictCount,
            active_club_memberships: activeMembershipCount,
            students_without_membership: studentsWithoutMembership,
            club_memberships_by_club: clubMemberships,
        });
    });

    function listPage(req, table, columns, searchFields, orderBy) {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const query = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const conditions = query ? `WHERE (${searchFields.map(field => `${field} LIKE @query`).join(' OR ')})` : '';
        const bindings = query ? { query: `%${query.replace(/[\\%_]/g, '\\$&')}%` } : {};
        const total = db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${conditions}`).get(bindings).count;
        const items = db.prepare(`
            SELECT ${columns} FROM ${table} ${conditions}
            ORDER BY ${orderBy} LIMIT @limit OFFSET @offset
        `).all({ ...bindings, limit, offset: (page - 1) * limit });
        return { items, page, limit, total };
    }

    const studentColumns = 's.student_id, s.usn, s.email, s.phone, s.fname, s.lname, s.year, s.branch, s.department_code, d.department_name, s.account_status, (s.password_hash IS NOT NULL) AS has_account, s.created_at';
    app.get('/api/admin/students', requireAdmin, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const departmentCode = typeof req.query.department_code === 'string' ? req.query.department_code : '';
        const year = Number.parseInt(req.query.year, 10);
        const membership = typeof req.query.membership === 'string' ? req.query.membership : '';
        const accountStatus = typeof req.query.account_status === 'string' ? req.query.account_status : '';
        const conditions = [];
        const bindings = {};
        if (search) {
            conditions.push('(s.fname LIKE @query OR s.lname LIKE @query OR s.usn LIKE @query OR s.email LIKE @query OR s.phone LIKE @query)');
            bindings.query = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
        }
        if (departmentCode) {
            if (!DEPARTMENTS.some(item => item.department_code === departmentCode)) throw new HttpError(400, 'Choose a valid department filter.');
            conditions.push('s.department_code = @departmentCode');
            bindings.departmentCode = departmentCode;
        }
        if (req.query.year !== undefined) {
            if (!ACADEMIC_YEARS.includes(year)) throw new HttpError(400, 'Choose a valid academic year filter.');
            conditions.push('s.year = @year');
            bindings.year = year;
        }
        if (membership === 'active') {
            conditions.push(`EXISTS (
                SELECT 1 FROM CLUB_MEMBERSHIPS m
                WHERE m.student_id = s.student_id AND m.status = 'active'
            )`);
        } else if (membership === 'none') {
            conditions.push(`NOT EXISTS (
                SELECT 1 FROM CLUB_MEMBERSHIPS m
                WHERE m.student_id = s.student_id AND m.status = 'active'
            )`);
        } else if (membership) {
            throw new HttpError(400, 'Choose a valid membership filter.');
        }
        if (accountStatus === 'no_account') {
            conditions.push('s.password_hash IS NULL');
        } else if (accountStatus === 'active' || accountStatus === 'suspended') {
            conditions.push('s.password_hash IS NOT NULL AND s.account_status = @accountStatus');
            bindings.accountStatus = accountStatus;
        } else if (accountStatus) {
            throw new HttpError(400, 'Choose a valid account status filter.');
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        const total = db.prepare(`
            SELECT COUNT(*) AS count FROM STUDENT s ${where}
        `).get(bindings).count;
        const items = db.prepare(`
            SELECT ${studentColumns} FROM STUDENT s
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            ${where} ORDER BY s.student_id DESC LIMIT @limit OFFSET @offset
        `).all({ ...bindings, limit, offset: (page - 1) * limit });
        const result = { items, page, limit, total };
        res.json({ ...result, items: result.items.map(serializeStudent) });
    });
    app.get('/api/admin/students/:id', requireAdmin, (req, res, next) => {
        const student = db.prepare(`
            SELECT ${studentColumns} FROM STUDENT s
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE s.student_id = ?
        `).get(req.params.id);
        if (!student) return next(new HttpError(404, 'Student not found.'));
        const registrations = db.prepare(`
            SELECT r.reg_id, r.event_id, r.entry_fee, r.status, r.waitlist_position,
                r.created_at AS registered_at, r.promotion_expires_at,
                e.event_name, e.event_date, e.start_time, e.end_date, e.end_time, e.location, c.club_name
            FROM REGISTRATION r
            JOIN EVENT e ON e.event_id = r.event_id
            JOIN CLUB c ON c.club_id = e.club_id
            WHERE r.student_id = ?
            ORDER BY r.created_at DESC, r.reg_id DESC
        `).all(req.params.id);
        const memberships = db.prepare(`
            SELECT m.membership_id, m.club_id, c.club_name, m.designation, m.status, m.joined_at, m.updated_at
            FROM CLUB_MEMBERSHIPS m JOIN CLUB c ON c.club_id = m.club_id
            WHERE m.student_id = ? ORDER BY m.joined_at DESC, m.membership_id DESC
        `).all(req.params.id);
        const waitlistHistory = db.prepare(`
            SELECT h.action, h.position, h.created_at, e.event_name, h.event_id
            FROM WAITLIST_HISTORY h JOIN EVENT e ON e.event_id = h.event_id
            WHERE h.student_id = ? ORDER BY h.history_id DESC
        `).all(req.params.id);
        const auditActivity = db.prepare(`
            SELECT action AS type, created_at, resource_type, resource_id, details
            FROM AUDIT_LOGS
            WHERE (resource_type = 'student' AND resource_id = ?)
               OR (resource_type = 'registration' AND resource_id IN (
                   SELECT CAST(reg_id AS TEXT) FROM REGISTRATION WHERE student_id = ?
               ))
            ORDER BY audit_id DESC LIMIT 100
        `).all(String(req.params.id), req.params.id);
        const activity = [
            { type: 'account.created', created_at: student.created_at, resource_type: 'student', resource_id: String(student.student_id) },
            ...registrations.map(item => ({
                type: 'event.registration',
                created_at: item.registered_at,
                resource_type: 'event',
                resource_id: String(item.event_id),
                details: item.event_name,
            })),
            ...waitlistHistory.map(item => ({
                type: `waitlist.${item.action}`,
                created_at: item.created_at,
                resource_type: 'event',
                resource_id: String(item.event_id),
                details: `${item.event_name}${item.position ? ` · position #${item.position}` : ''}`,
            })),
            ...memberships.flatMap(item => [
                {
                    type: 'club.join',
                    created_at: item.joined_at,
                    resource_type: 'club',
                    resource_id: String(item.club_id),
                    details: item.club_name,
                },
                ...(item.status === 'left' ? [{
                    type: 'club.leave',
                    created_at: item.updated_at,
                    resource_type: 'club',
                    resource_id: String(item.club_id),
                    details: item.club_name,
                }] : []),
            ]),
            ...auditActivity,
        ].sort((first, second) => String(second.created_at ?? '').localeCompare(String(first.created_at ?? ''))).slice(0, 100);
        res.json({
            student: serializeStudent(student),
            club_memberships: memberships,
            registrations,
            waitlist_history: waitlistHistory,
            activity,
        });
    });
    app.get('/api/admin/clubs', requireEventManager, (req, res) => {
        if (req.session.user.role === 'organizer') {
            const result = db.prepare('SELECT * FROM CLUB WHERE club_id = ?')
                .get(req.session.user.club_id);
            return res.json({
                items: result ? [result] : [],
                page: 1,
                limit: 100,
                total: result ? 1 : 0,
            });
        }
        res.json(listPage(req, 'CLUB', '*', ['club_name', 'category', 'description'], 'club_id DESC'));
    });
    app.get('/api/admin/clubs/:id/albums', requireEventManager, asyncRoute((req, res) => {
        const clubId = Number(req.params.id);
        assertCanManageClub(req.session.user, clubId);
        const albums = db.prepare(`
            SELECT a.*, e.event_name, e.event_date,
                (SELECT COUNT(*) FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id) AS image_count,
                COALESCE((SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.image_id = a.cover_image_id),
                         (SELECT image_path FROM GALLERY_IMAGE gi WHERE gi.album_id = a.album_id ORDER BY gi.display_order, gi.image_id LIMIT 1)) AS cover_path
            FROM GALLERY_ALBUM a LEFT JOIN EVENT e ON e.event_id = a.event_id
            WHERE a.club_id = ? ORDER BY a.created_at DESC
        `).all(clubId);
        res.json(albums);
    }));
    app.post('/api/admin/clubs/:id/albums', ...eventManagerMutation((req, res) => {
        const clubId = Number(req.params.id);
        assertCanManageClub(req.session.user, clubId);
        const body = validate(z.object({
            title: z.string().trim().min(1).max(160),
            description: z.string().trim().max(5000).optional(),
            event_id: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
            publication_status: z.enum(['draft', 'published']).optional(),
        }).strict(), req.body);
        if (body.event_id) {
            const event = db.prepare('SELECT club_id FROM EVENT WHERE event_id = ?').get(body.event_id);
            if (!event || event.club_id !== clubId) throw new HttpError(400, 'Choose an event belonging to this club.');
        }
        const result = db.prepare(`
            INSERT INTO GALLERY_ALBUM (club_id, event_id, title, description, publication_status, created_by)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(clubId, body.event_id ?? null, body.title, body.description ?? '', body.publication_status ?? 'published', req.session.user.id);
        audit(req.session.user, 'gallery.album.create', 'gallery_album', result.lastInsertRowid);
        res.status(201).json({ album_id: Number(result.lastInsertRowid) });
    }));
    app.patch('/api/admin/albums/:id', ...eventManagerMutation((req, res) => {
        const album = db.prepare('SELECT * FROM GALLERY_ALBUM WHERE album_id = ?').get(req.params.id);
        if (!album) throw new HttpError(404, 'Album not found.');
        assertCanManageClub(req.session.user, album.club_id);
        const body = validate(z.object({
            title: z.string().trim().min(1).max(160).optional(),
            description: z.string().trim().max(5000).optional(),
            publication_status: z.enum(['draft', 'published']).optional(),
            cover_image_id: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
        }).strict(), req.body);
        if (body.cover_image_id) {
            const image = db.prepare('SELECT album_id FROM GALLERY_IMAGE WHERE image_id = ?').get(body.cover_image_id);
            if (!image || image.album_id !== album.album_id) throw new HttpError(400, 'Choose an image from this album.');
        }
        const fields = [];
        const values = [];
        for (const key of ['title', 'description', 'publication_status', 'cover_image_id']) {
            if (Object.hasOwn(body, key)) { fields.push(`${key} = ?`); values.push(body[key] ?? null); }
        }
        if (!fields.length) throw new HttpError(400, 'Provide album changes.');
        fields.push('updated_at = CURRENT_TIMESTAMP');
        values.push(album.album_id);
        db.prepare(`UPDATE GALLERY_ALBUM SET ${fields.join(', ')} WHERE album_id = ?`).run(...values);
        audit(req.session.user, 'gallery.album.update', 'gallery_album', album.album_id);
        res.json({ message: 'Album updated.' });
    }));
    app.delete('/api/admin/albums/:id', ...eventManagerMutation((req, res) => {
        const album = db.prepare('SELECT * FROM GALLERY_ALBUM WHERE album_id = ?').get(req.params.id);
        if (!album) throw new HttpError(404, 'Album not found.');
        assertCanManageClub(req.session.user, album.club_id);
        const images = db.prepare('SELECT image_path FROM GALLERY_IMAGE WHERE album_id = ?').all(album.album_id);
        db.prepare('DELETE FROM GALLERY_ALBUM WHERE album_id = ?').run(album.album_id);
        for (const image of images) {
            const file = path.basename(image.image_path);
            const fullPath = path.join(galleryImageDirectory, file);
            if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
        }
        audit(req.session.user, 'gallery.album.delete', 'gallery_album', album.album_id);
        res.status(204).end();
    }));
    app.post('/api/admin/albums/:id/images', requireEventManager, requireCsrf, galleryImageUpload.array('images', 10), asyncRoute((req, res, next) => {
        const album = db.prepare('SELECT * FROM GALLERY_ALBUM WHERE album_id = ?').get(req.params.id);
        if (!album) return next(new HttpError(404, 'Album not found.'));
        assertCanManageClub(req.session.user, album.club_id);
        if (!req.files?.length) return next(new HttpError(400, 'Choose at least one image.'));
        const inserted = db.transaction(() => req.files.map((file, offset) => {
            const bytes = file.buffer;
            const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
            const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            const isWebp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
            const extension = isJpeg ? 'jpg' : isPng ? 'png' : isWebp ? 'webp' : null;
            if (!extension) throw new HttpError(400, 'The uploaded file is not a valid JPEG, PNG, or WebP image.');
            const filename = `${crypto.randomUUID()}.${extension}`;
            fs.writeFileSync(path.join(galleryImageDirectory, filename), bytes, { flag: 'wx' });
            const maxOrder = db.prepare('SELECT COALESCE(MAX(display_order), -1) AS value FROM GALLERY_IMAGE WHERE album_id = ?').get(album.album_id).value;
            const result = db.prepare(`
                INSERT INTO GALLERY_IMAGE (album_id, image_path, caption, display_order, uploaded_by)
                VALUES (?, ?, ?, ?, ?)
            `).run(album.album_id, `/uploads/gallery/${filename}`, '', maxOrder + offset + 1, req.session.user.id);
            return { image_id: Number(result.lastInsertRowid), image_path: `/uploads/gallery/${filename}` };
        }));
        const images = inserted();
        audit(req.session.user, 'gallery.images.upload', 'gallery_album', album.album_id, `${images.length} images`);
        res.status(201).json({ images });
    }));
    app.patch('/api/admin/albums/:albumId/images/:imageId', ...eventManagerMutation((req, res) => {
        const image = db.prepare('SELECT gi.*, ga.club_id FROM GALLERY_IMAGE gi JOIN GALLERY_ALBUM ga ON ga.album_id = gi.album_id WHERE gi.image_id = ? AND gi.album_id = ?')
            .get(req.params.imageId, req.params.albumId);
        if (!image) throw new HttpError(404, 'Image not found.');
        assertCanManageClub(req.session.user, image.club_id);
        const body = validate(z.object({ caption: z.string().trim().max(500).optional(), display_order: z.coerce.number().int().min(0).optional() }).strict(), req.body);
        const fields = []; const values = [];
        if (Object.hasOwn(body, 'caption')) { fields.push('caption = ?'); values.push(body.caption); }
        if (Object.hasOwn(body, 'display_order')) { fields.push('display_order = ?'); values.push(body.display_order); }
        if (!fields.length) throw new HttpError(400, 'Provide image changes.');
        values.push(image.image_id);
        db.prepare(`UPDATE GALLERY_IMAGE SET ${fields.join(', ')} WHERE image_id = ?`).run(...values);
        res.json({ message: 'Image updated.' });
    }));
    app.delete('/api/admin/albums/:albumId/images/:imageId', ...eventManagerMutation((req, res) => {
        const image = db.prepare('SELECT gi.*, ga.club_id FROM GALLERY_IMAGE gi JOIN GALLERY_ALBUM ga ON ga.album_id = gi.album_id WHERE gi.image_id = ? AND gi.album_id = ?')
            .get(req.params.imageId, req.params.albumId);
        if (!image) throw new HttpError(404, 'Image not found.');
        assertCanManageClub(req.session.user, image.club_id);
        db.prepare('UPDATE GALLERY_ALBUM SET cover_image_id = NULL WHERE cover_image_id = ?').run(image.image_id);
        db.prepare('DELETE FROM GALLERY_IMAGE WHERE image_id = ?').run(image.image_id);
        const fullPath = path.join(galleryImageDirectory, path.basename(image.image_path));
        if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
        audit(req.session.user, 'gallery.image.delete', 'gallery_image', image.image_id);
        res.status(204).end();
    }));
    app.get('/api/admin/clubs/:id', requireEventManager, asyncRoute((req, res) => {
        const club = db.prepare('SELECT * FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!club) throw new HttpError(404, 'Club not found.');
        assertCanManageClub(req.session.user, club.club_id);
        const memberships = db.prepare(`
            SELECT m.membership_id, m.student_id, s.fname || ' ' || s.lname AS student_name,
                s.usn, s.email, s.phone, s.year, d.department_name, m.designation, m.status, m.joined_at
            FROM CLUB_MEMBERSHIPS m
            JOIN STUDENT s ON s.student_id = m.student_id
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE m.club_id = ?
            ORDER BY m.joined_at DESC, m.membership_id DESC
        `).all(club.club_id);
        const events = db.prepare(`
            ${publicEventsQuery} WHERE e.club_id = ?
            ORDER BY e.event_date DESC, e.start_time, e.event_id DESC
        `).all(club.club_id).map(serializePublicEvent);
        res.json({ club, memberships, events });
    }));
    app.get('/api/admin/events', requireEventManager, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const clubId = Number.parseInt(req.query.club_id, 10);
        const conditions = [];
        const bindings = {};
        if (search) {
            conditions.push('(e.event_name LIKE @query OR e.location LIKE @query OR c.club_name LIKE @query)');
            bindings.query = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
        }
        if (Number.isInteger(clubId) && clubId > 0) {
            conditions.push('e.club_id = @clubId');
            bindings.clubId = clubId;
        }
        if (req.session.user.role === 'organizer') {
            conditions.push('e.club_id = @authorizedClubId');
            bindings.authorizedClubId = req.session.user.club_id;
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        const total = db.prepare(`
            SELECT COUNT(*) AS count FROM EVENT e JOIN CLUB c ON c.club_id = e.club_id ${where}
        `).get(bindings).count;
        const items = db.prepare(`
            ${publicEventsQuery} ${where}
            ORDER BY e.event_date DESC, e.event_id DESC LIMIT @limit OFFSET @offset
        `).all({ ...bindings, limit, offset: (page - 1) * limit }).map(serializePublicEvent);
        res.json({ items, page, limit, total });
    });
    app.get('/api/admin/events/:id', requireEventManager, asyncRoute((req, res) => {
        const event = db.prepare(`${publicEventsQuery} WHERE e.event_id = ?`).get(req.params.id);
        if (!event) throw new HttpError(404, 'Event not found.');
        assertCanManageClub(req.session.user, event.club_id);
        const registrations = db.prepare(`
            SELECT r.reg_id, r.student_id, s.fname || ' ' || s.lname AS student_name,
                s.usn, s.email, s.phone, s.year, d.department_name, r.entry_fee, r.status,
                r.waitlist_position, r.created_at AS registered_at, r.promotion_expires_at
            FROM REGISTRATION r
            JOIN STUDENT s ON s.student_id = r.student_id
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE r.event_id = ?
            ORDER BY r.created_at DESC, r.reg_id DESC
        `).all(event.event_id);
        res.json({ event: serializePublicEvent(event), registrations });
    }));
    app.get('/api/admin/clubs/:id/members/pdf', requireEventManager, asyncRoute((req, res) => {
        const clubId = Number(req.params.id);
        assertCanManageClub(req.session.user, clubId);
        const club = db.prepare('SELECT club_name FROM CLUB WHERE club_id = ?').get(clubId);
        if (!club) throw new HttpError(404, 'Club not found.');
        const includeEmail = req.query.include_email === 'true';
        const includePhone = req.query.include_phone === 'true';
        const scope = req.query.scope === 'filtered' ? 'filtered' : 'all';
        const conditions = ['m.club_id = ?'];
        const bindings = [clubId];
        if (scope === 'filtered') {
            if (typeof req.query.search === 'string' && req.query.search.trim()) {
                conditions.push('(s.fname LIKE ? OR s.lname LIKE ? OR s.usn LIKE ? OR s.email LIKE ? OR s.phone LIKE ?)');
                const query = `%${req.query.search.trim().replace(/[\\%_]/g, '\\$&')}%`;
                bindings.push(query, query, query, query, query);
            }
            if (['active', 'left', 'suspended'].includes(req.query.status)) {
                conditions.push('m.status = ?'); bindings.push(req.query.status);
            }
        }
        const rows = db.prepare(`
            SELECT s.fname || ' ' || s.lname AS student_name, s.usn, s.department_code,
                d.department_name, s.email, s.phone, s.year, m.status, m.joined_at
            FROM CLUB_MEMBERSHIPS m JOIN STUDENT s ON s.student_id = m.student_id
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE ${conditions.join(' AND ')} ORDER BY s.lname, s.fname
        `).all(...bindings);
        const date = new Date().toISOString().slice(0, 10);
        const safeName = club.club_name.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'Club';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}_Members_${date}.pdf"`);
        const doc = new PDFDocument({ size: 'A4', margin: 36, layout: includeEmail || includePhone ? 'landscape' : 'portrait' });
        doc.pipe(res);
        doc.fontSize(16).text('ClubHub', { align: 'right' }).fontSize(20).text('CLUB MEMBERSHIP REPORT');
        doc.moveDown(0.3).fontSize(11).text(`Club: ${club.club_name}`);
        doc.text(`Total exported members: ${rows.length}`);
        doc.text(`Scope: ${scope === 'all' ? 'All memberships' : 'Currently applied filters'}`);
        doc.text(`Generation date: ${date}`);
        doc.moveDown();
        const headers = ['S.No.', 'Student', 'USN', 'Department', 'Year', 'Status'];
        if (includeEmail) headers.push('Email');
        if (includePhone) headers.push('Phone');
        let y = doc.y;
        doc.fontSize(8);
        headers.forEach((header, index) => doc.text(header, 36 + index * ((doc.page.width - 72) / headers.length), y, { width: (doc.page.width - 72) / headers.length - 4 }));
        y += 18;
        rows.forEach((row, index) => {
            if (y > doc.page.height - 70) { doc.addPage(); y = 36; }
            const values = [String(index + 1), row.student_name, row.usn || '—', row.department_name || '—', `Year ${row.year}`, row.status];
            if (includeEmail) values.push(row.email || '—');
            if (includePhone) values.push(row.phone || 'Not provided');
            doc.fontSize(8);
            values.forEach((value, columnIndex) => doc.text(String(value), 36 + columnIndex * ((doc.page.width - 72) / headers.length), y, { width: (doc.page.width - 72) / headers.length - 4 }));
            y += 24;
        });
        const pages = doc.bufferedPageRange();
        for (let index = 0; index < pages.count; index += 1) {
            doc.switchToPage(index);
            doc.fontSize(8).text(`Page ${index + 1} of ${pages.count} · Generated by ClubHub · ${date}`, 36, doc.page.height - 48, { align: 'center' });
        }
        doc.end();
    }));
    app.get('/api/admin/events/:id/participants/pdf', requireEventManager, asyncRoute((req, res) => {
        const eventId = Number(req.params.id);
        const event = db.prepare(`${publicEventsQuery} WHERE e.event_id = ?`).get(eventId);
        if (!event) throw new HttpError(404, 'Event not found.');
        assertCanManageClub(req.session.user, event.club_id);
        const includeEmail = req.query.include_email === 'true';
        const includePhone = req.query.include_phone === 'true';
        const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
        const conditions = ['r.event_id = ?']; const bindings = [eventId];
        if (scope === 'confirmed') { conditions.push("r.status IN ('confirmed', 'promotion_pending')"); }
        else if (scope === 'waitlisted') { conditions.push("r.status = 'waitlisted'"); }
        else if (scope === 'filtered') {
            if (typeof req.query.search === 'string' && req.query.search.trim()) {
                conditions.push('(s.fname LIKE ? OR s.lname LIKE ? OR s.usn LIKE ?)');
                const query = `%${req.query.search.trim().replace(/[\\%_]/g, '\\$&')}%`;
                bindings.push(query, query, query);
            }
            if (['confirmed', 'waitlisted', 'cancelled', 'promotion_pending', 'promotion_expired'].includes(req.query.status)) {
                conditions.push('r.status = ?'); bindings.push(req.query.status);
            }
        }
        const rows = db.prepare(`
            SELECT s.fname || ' ' || s.lname AS student_name, s.usn, d.department_name, s.year,
                s.email, s.phone, r.status, r.created_at
            FROM REGISTRATION r JOIN STUDENT s ON s.student_id = r.student_id
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE ${conditions.join(' AND ')} ORDER BY r.created_at, r.reg_id
        `).all(...bindings);
        const date = new Date().toISOString().slice(0, 10);
        const safeName = event.event_name.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'Event';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}_Participants_${date}.pdf"`);
        const doc = new PDFDocument({ size: 'A4', margin: 36, layout: includeEmail || includePhone ? 'landscape' : 'portrait' });
        doc.pipe(res);
        doc.fontSize(16).text('ClubHub', { align: 'right' }).fontSize(20).text('EVENT PARTICIPANT REPORT');
        doc.moveDown(0.3).fontSize(11).text(`Event: ${event.event_name}`).text(`Club: ${event.club_name}`).text(`Event date: ${event.event_date}`);
        doc.text(`Total exported registrations: ${rows.length}`).text(`Scope: ${scope}`).text(`Generation date: ${date}`);
        doc.moveDown();
        const headers = ['S.No.', 'Student', 'USN', 'Department', 'Year', 'Status'];
        if (includeEmail) headers.push('Email');
        if (includePhone) headers.push('Phone');
        let y = doc.y;
        doc.fontSize(8);
        headers.forEach((header, index) => doc.text(header, 36 + index * ((doc.page.width - 72) / headers.length), y, { width: (doc.page.width - 72) / headers.length - 4 }));
        y += 18;
        rows.forEach((row, index) => {
            if (y > doc.page.height - 70) { doc.addPage(); y = 36; }
            const values = [String(index + 1), row.student_name, row.usn || '—', row.department_name || '—', `Year ${row.year}`, row.status];
            if (includeEmail) values.push(row.email || '—');
            if (includePhone) values.push(row.phone || 'Not provided');
            values.forEach((value, columnIndex) => doc.text(String(value), 36 + columnIndex * ((doc.page.width - 72) / headers.length), y, { width: (doc.page.width - 72) / headers.length - 4 }));
            y += 24;
        });
        const pages = doc.bufferedPageRange();
        for (let index = 0; index < pages.count; index += 1) {
            doc.switchToPage(index);
            doc.fontSize(8).text(`Page ${index + 1} of ${pages.count} · Generated by ClubHub · ${date}`, 36, doc.page.height - 48, { align: 'center' });
        }
        doc.end();
    }));
    app.get('/api/admin/registrations', requireEventManager, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const conditions = [];
        const bindings = {};
        if (search) {
            conditions.push('(s.fname LIKE @query OR s.lname LIKE @query OR s.usn LIKE @query OR e.event_name LIKE @query OR c.club_name LIKE @query)');
            bindings.query = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
        }
        if (req.session.user.role === 'organizer') {
            conditions.push('e.club_id = @authorizedClubId');
            bindings.authorizedClubId = req.session.user.club_id;
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        const total = db.prepare(`
            SELECT COUNT(*) AS count FROM REGISTRATION r JOIN STUDENT s ON s.student_id = r.student_id
            JOIN EVENT e ON e.event_id = r.event_id JOIN CLUB c ON c.club_id = e.club_id ${where}
        `).get(bindings).count;
        const items = db.prepare(`
            SELECT r.reg_id, r.student_id, r.event_id, r.entry_fee, r.status, r.waitlist_position, s.usn, s.email,
                s.fname || ' ' || s.lname AS student_name, e.event_name, e.event_date, e.club_id, c.club_name
            FROM REGISTRATION r JOIN STUDENT s ON s.student_id = r.student_id
            JOIN EVENT e ON e.event_id = r.event_id JOIN CLUB c ON c.club_id = e.club_id
            ${where} ORDER BY r.reg_id DESC LIMIT @limit OFFSET @offset
        `).all({ ...bindings, limit, offset: (page - 1) * limit });
        res.json({ items, page, limit, total });
    });

    app.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const total = db.prepare('SELECT COUNT(*) AS count FROM AUDIT_LOGS').get().count;
        const items = db.prepare(`
            SELECT audit_id, actor_id, actor_role, action, resource_type, resource_id, created_at
            FROM AUDIT_LOGS ORDER BY audit_id DESC LIMIT ? OFFSET ?
        `).all(limit, (page - 1) * limit);
        res.json({ items, page, limit, total });
    });

    app.get('/api/admin/settings/waitlist', requireAdmin, (_req, res) => {
        const minutes = Number(db.prepare(`
            SELECT setting_value FROM APP_SETTINGS WHERE setting_key = 'waitlist_confirmation_minutes'
        `).get()?.setting_value ?? 30);
        res.json({ confirmation_minutes: minutes });
    });
    app.patch('/api/admin/settings/waitlist', ...adminMutation((req, res) => {
        const body = validate(z.object({ confirmation_minutes: z.coerce.number().int().min(5).max(1440) }), req.body);
        db.prepare(`
            UPDATE APP_SETTINGS SET setting_value = ?, updated_at = CURRENT_TIMESTAMP
            WHERE setting_key = 'waitlist_confirmation_minutes'
        `).run(String(body.confirmation_minutes));
        audit(req.session.user, 'admin.settings.waitlist.update', 'settings', 'waitlist_confirmation_minutes');
        res.json({ confirmation_minutes: body.confirmation_minutes });
    }));

    app.get('/api/student/notifications', requireStudent, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const category = typeof req.query.category === 'string' ? req.query.category : undefined;
        if (category && !['club_updates', 'event_announcements', 'registrations', 'important_updates'].includes(category)) {
            throw new HttpError(400, 'Choose a valid notification category.');
        }
        processOpenEventAnnouncements();
        processDueEventReminders();
        res.json(listNotifications(db, 'student', req.session.user.id, { page, limit, category }));
    });
    app.patch('/api/student/notifications/:id/read', requireStudent, requireCsrf, (req, res, next) => {
        const result = db.prepare(`
            UPDATE NOTIFICATIONS SET read_at = CURRENT_TIMESTAMP
            WHERE notification_id = ? AND recipient_role = 'student' AND recipient_id = ?
        `).run(req.params.id, req.session.user.id);
        if (!result.changes) return next(new HttpError(404, 'Notification not found.'));
        res.status(204).end();
    });
    app.post('/api/student/notifications/read-all', requireStudent, requireCsrf, (req, res) => {
        db.prepare(`
            UPDATE NOTIFICATIONS SET read_at = CURRENT_TIMESTAMP
            WHERE recipient_role = 'student' AND recipient_id = ? AND read_at IS NULL
        `).run(req.session.user.id);
        res.status(204).end();
    });
    app.get('/api/organizer/notifications', requireOrganizer, (req, res) => {
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const category = typeof req.query.category === 'string' ? req.query.category : undefined;
        if (category && !['club_updates', 'event_announcements', 'registrations', 'important_updates'].includes(category)) {
            throw new HttpError(400, 'Choose a valid notification category.');
        }
        res.json(listNotifications(db, 'organizer', req.session.user.id, { page, limit, category }));
    });
    app.patch('/api/organizer/notifications/:id/read', requireOrganizer, requireCsrf, (req, res, next) => {
        const result = db.prepare(`
            UPDATE NOTIFICATIONS SET read_at = CURRENT_TIMESTAMP
            WHERE notification_id = ? AND recipient_role = 'organizer' AND recipient_id = ?
        `).run(req.params.id, req.session.user.id);
        if (!result.changes) return next(new HttpError(404, 'Notification not found.'));
        res.status(204).end();
    });
    app.post('/api/organizer/notifications/read-all', requireOrganizer, requireCsrf, (req, res) => {
        db.prepare(`
            UPDATE NOTIFICATIONS SET read_at = CURRENT_TIMESTAMP
            WHERE recipient_role = 'organizer' AND recipient_id = ? AND read_at IS NULL
        `).run(req.session.user.id);
        res.status(204).end();
    });

    function adminMutation(handler) {
        return [requireAdmin, requireCsrf, asyncRoute((req, res, next) => handler(req, res, next))];
    }

    function eventManagerMutation(handler) {
        return [requireEventManager, requireCsrf, asyncRoute((req, res, next) => handler(req, res, next))];
    }

    function assertCanManageClub(user, clubId) {
        if (user.role === 'admin') return;
        const account = db.prepare(`
            SELECT account_role, club_id FROM ADMINS WHERE admin_id = ?
        `).get(user.id);
        if (!account || account.account_role !== 'organizer' || account.club_id !== Number(clubId)) {
            throw new HttpError(403, 'You do not have permission to manage this club’s events.');
        }
    }

    app.get('/api/admin/organizers', requireAdmin, (req, res) => {
        const organizers = db.prepare(`
            SELECT a.admin_id, a.email, a.club_id, c.club_name, a.created_at
            FROM ADMINS a LEFT JOIN CLUB c ON c.club_id = a.club_id
            WHERE a.account_role = 'organizer'
            ORDER BY a.admin_id DESC
        `).all();
        res.json(organizers);
    });
    app.post('/api/admin/organizers', ...adminMutation(async (req, res) => {
        const body = validate(z.object({
            email: emailSchema,
            club_id: z.coerce.number().int().positive(),
        }).strict(), req.body);
        if (!db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(body.club_id)) {
            throw new HttpError(400, 'Select an existing club.');
        }
        const email = normalizeEmail(body.email);
        const temporaryPassword = `A${crypto.randomBytes(16).toString('hex')}`;
        const passwordHash = await bcrypt.hash(temporaryPassword, 12);
        const result = db.prepare(`
            INSERT INTO ADMINS (email, password_hash, account_role, club_id)
            VALUES (?, ?, 'organizer', ?)
        `).run(email, passwordHash, body.club_id);
        const organizerId = Number(result.lastInsertRowid);
        audit(req.session.user, 'admin.organizer.create', 'organizer', organizerId, JSON.stringify({ email, club_id: body.club_id }));
        res.status(201).json({ admin_id: organizerId, email, club_id: body.club_id, temporary_password: temporaryPassword });
    }));

    function createStudent(body) {
        const departmentInputSchema = z.enum([
            ...DEPARTMENTS.map(item => item.department_code),
            ...DEPARTMENTS.map(item => item.department_name),
        ]);
        const studentSchema = z.object({
            fname: nameSchema,
            lname: nameSchema,
            year: yearSchema,
            department_code: departmentInputSchema.optional(),
            branch: departmentInputSchema.optional(),
            phone: z.string().optional(),
        }).refine(value => value.department_code || value.branch, 'Choose a valid department.');
        const values = validate(studentSchema, body);
        const departmentValue = values.department_code || values.branch;
        const department = DEPARTMENTS.find(item => item.department_code === departmentValue || item.department_name === departmentValue);
        const phone = Object.hasOwn(values, 'phone') ? normalizeIndianPhone(values.phone) : null;
        return { fname: values.fname, lname: values.lname, year: values.year, department_code: department.department_code, phone };
    }

    app.post('/api/admin/students', ...adminMutation((req, res) => {
        const body = validate(z.object({
            fname: nameSchema,
            lname: nameSchema,
            year: yearSchema,
            department_code: departmentSchema,
            phone: z.string(),
        }).strict(), req.body);
        const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
        const phone = normalizeIndianPhone(body.phone);
        const result = db.prepare(`
            INSERT INTO STUDENT (fname, lname, year, branch, department_code, phone, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `).run(body.fname, body.lname, body.year, department.department_name, body.department_code, phone);
        audit(req.session.user, 'admin.student.create', 'student', result.lastInsertRowid);
        res.status(201).json({ student_id: Number(result.lastInsertRowid) });
    }));
    app.patch('/api/admin/students/:id', ...adminMutation((req, res, next) => {
        const body = validate(z.object({
            fname: nameSchema,
            lname: nameSchema,
            year: yearSchema,
            department_code: departmentSchema,
            phone: z.string().optional(),
        }).strict(), req.body);
        const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
        const phone = Object.hasOwn(body, 'phone') ? normalizeIndianPhone(body.phone) : null;
        const phoneClause = phone ? 'phone = ?, ' : '';
        const phoneBindings = phone ? [phone] : [];
        const result = db.prepare(`
            UPDATE STUDENT SET fname = ?, lname = ?, year = ?, branch = ?, department_code = ?, ${phoneClause}updated_at = CURRENT_TIMESTAMP
            WHERE student_id = ?
        `).run(body.fname, body.lname, body.year, department.department_name, body.department_code, ...phoneBindings, req.params.id);
        if (!result.changes) throw new HttpError(404, 'Student not found.');
        audit(req.session.user, 'admin.student.update', 'student', req.params.id);
        res.json({ message: 'Student updated.' });
    }));
    app.patch('/api/admin/students/:id/status', ...adminMutation((req, res) => {
        const body = validate(z.object({ account_status: z.enum(['active', 'suspended']) }), req.body);
        const result = db.prepare('UPDATE STUDENT SET account_status = ?, updated_at = CURRENT_TIMESTAMP WHERE student_id = ?')
            .run(body.account_status, req.params.id);
        if (!result.changes) throw new HttpError(404, 'Student not found.');
        audit(req.session.user, `admin.student.${body.account_status}`, 'student', req.params.id);
        res.json({ message: 'Student account status updated.' });
    }));
    app.delete('/api/admin/students/:id', ...adminMutation((req, res, next) => {
        const result = db.prepare('DELETE FROM STUDENT WHERE student_id = ?').run(req.params.id);
        if (!result.changes) throw new HttpError(404, 'Student not found.');
        audit(req.session.user, 'admin.student.delete', 'student', req.params.id);
        res.status(204).end();
    }));

    function normalizeClub(input) {
        const values = validate(clubSchema, input);
        for (const imagePath of [values.logo_path, values.banner_path]) {
            if (imagePath && !fs.existsSync(path.join(clubImageDirectory, path.basename(imagePath)))) {
                throw new HttpError(400, 'Choose an image uploaded to ClubHub.');
            }
        }
        return {
            club_name: values.club_name,
            description: values.description,
            category: values.category,
            founding_year: values.founding_year ?? null,
            founder_name: values.founder_name || null,
            president_name: values.president_name,
            president_email: values.president_email,
            president_phone: values.president_phone,
            mission: values.mission ?? '',
            contact_email: values.contact_email || null,
            contact_phone: values.contact_phone || null,
            logo_path: values.logo_path ?? null,
            banner_path: values.banner_path ?? null,
        };
    }

    function saveClubImage(req, res, next) {
        if (!req.file) return next(new HttpError(400, 'Choose an image to upload.'));
        const bytes = req.file.buffer;
        const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        const isWebp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
        const extension = isJpeg ? 'jpg' : isPng ? 'png' : isWebp ? 'webp' : null;
        if (!extension) return next(new HttpError(400, 'The uploaded file is not a valid JPEG, PNG, or WebP image.'));
        fs.mkdirSync(clubImageDirectory, { recursive: true });
        const filename = `${crypto.randomUUID()}.${extension}`;
        fs.writeFileSync(path.join(clubImageDirectory, filename), bytes, { flag: 'wx' });
        cleanupOrphanClubImages();
        res.status(201).json({ image_path: `/uploads/clubs/${filename}` });
    }

    app.post('/api/admin/club-images', requireAdmin, requireCsrf, clubImageUpload.single('image'), saveClubImage);
    app.post('/api/organizer/clubs/:id/images', requireOrganizer, requireCsrf, clubImageUpload.single('image'), (req, res, next) => {
        const clubId = Number(req.params.id);
        if (!Number.isSafeInteger(clubId) || clubId <= 0) return next(new HttpError(400, 'Choose a valid club.'));
        assertCanManageClub(req.session.user, clubId);
        return saveClubImage(req, res, next);
    });

    function removeUnusedClubImage(imagePath, now = Date.now()) {
        if (!imagePath) return;
        const filename = path.basename(imagePath);
        if (!CLUB_IMAGE_FILENAME_PATTERN.test(filename) || imagePath !== `/uploads/clubs/${filename}`) return;
        const stillReferenced = db.prepare('SELECT 1 FROM CLUB WHERE logo_path = ? OR banner_path = ? LIMIT 1')
            .get(imagePath, imagePath);
        if (!stillReferenced) {
            const filePath = path.join(clubImageDirectory, filename);
            if (path.dirname(filePath) !== clubImageDirectory || !fs.existsSync(filePath)) return;
            if (now - fs.statSync(filePath).mtimeMs < ORPHAN_CLUB_IMAGE_MAX_AGE_MS) return;
            fs.unlinkSync(filePath);
        }
    }

    function cleanupOrphanClubImages(now = Date.now()) {
        if (!fs.existsSync(clubImageDirectory)) return;
        for (const entry of fs.readdirSync(clubImageDirectory, { withFileTypes: true })) {
            if (!entry.isFile() || !CLUB_IMAGE_FILENAME_PATTERN.test(entry.name)) continue;
            removeUnusedClubImage(`/uploads/clubs/${entry.name}`, now);
        }
    }
    cleanupOrphanClubImages();

    app.get('/api/organizer/club', requireOrganizer, (req, res, next) => {
        const clubId = req.session.user.club_id;
        if (!clubId) return next(new HttpError(403, 'No club is assigned to this organizer account.'));
        const club = db.prepare(`
            SELECT c.*,
                (SELECT COUNT(*) FROM CLUB_MEMBERSHIPS m
                 WHERE m.club_id = c.club_id AND m.status = 'active') AS active_member_count,
                (SELECT COUNT(*) FROM EVENT e WHERE e.club_id = c.club_id AND e.status != 'draft') AS event_count
            FROM CLUB c WHERE c.club_id = ?
        `).get(clubId);
        if (!club) return next(new HttpError(404, 'Assigned club not found.'));
        const events = db.prepare(`${publicEventsQuery} WHERE e.club_id = ? ORDER BY e.event_date, e.start_time, e.event_id`)
            .all(clubId).map(serializePublicEvent);
        res.json({ club, events });
    });
    app.patch('/api/organizer/club', ...eventManagerMutation((req, res) => {
        if (req.session.user.role !== 'organizer' || !req.session.user.club_id) {
            throw new HttpError(403, 'An assigned organizer account is required.');
        }
        const clubId = Number(req.session.user.club_id);
        assertCanManageClub(req.session.user, clubId);
        const values = normalizeClub(req.body);
        const existing = db.prepare('SELECT logo_path, banner_path FROM CLUB WHERE club_id = ?').get(clubId);
        if (!existing) throw new HttpError(404, 'Assigned club not found.');
        db.prepare(`
            UPDATE CLUB SET club_name = @club_name, description = @description, category = @category,
                founding_year = @founding_year, founder_name = @founder_name,
                president_name = @president_name, president_email = @president_email,
                president_phone = @president_phone, mission = @mission,
                contact_email = @contact_email, contact_phone = @contact_phone,
                logo_path = @logo_path, banner_path = @banner_path
            WHERE club_id = @club_id
        `).run({ ...values, club_id: clubId });
        if (existing.logo_path !== values.logo_path) removeUnusedClubImage(existing.logo_path);
        if (existing.banner_path !== values.banner_path) removeUnusedClubImage(existing.banner_path);
        audit(req.session.user, 'organizer.club.update', 'club', clubId);
        res.json({ message: 'Club profile updated.' });
    }));
    app.get('/api/organizer/members', requireOrganizer, (req, res) => {
        const clubId = req.session.user.club_id;
        if (!clubId) throw new HttpError(403, 'No club is assigned to this organizer account.');
        const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
        const conditions = ['m.club_id = ?', "m.status = 'active'"];
        const bindings = [clubId];
        if (search) {
            conditions.push('(s.fname LIKE ? OR s.lname LIKE ? OR s.usn LIKE ?)');
            const query = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
            bindings.push(query, query, query);
        }
        if (req.query.year !== undefined) {
            const year = Number.parseInt(req.query.year, 10);
            if (!ACADEMIC_YEARS.includes(year)) throw new HttpError(400, 'Choose a valid academic year filter.');
            conditions.push('s.year = ?');
            bindings.push(year);
        }
        if (req.query.department_code !== undefined) {
            if (!DEPARTMENTS.some(item => item.department_code === req.query.department_code)) {
                throw new HttpError(400, 'Choose a valid department filter.');
            }
            conditions.push('s.department_code = ?');
            bindings.push(req.query.department_code);
        }
        const where = conditions.join(' AND ');
        const total = db.prepare(`
            SELECT COUNT(*) AS count FROM CLUB_MEMBERSHIPS m
            JOIN STUDENT s ON s.student_id = m.student_id WHERE ${where}
        `).get(...bindings).count;
        const items = db.prepare(`
            SELECT m.membership_id, m.student_id, s.fname || ' ' || s.lname AS student_name,
                s.usn, s.email, s.phone, s.year, d.department_name, m.designation, m.joined_at
            FROM CLUB_MEMBERSHIPS m JOIN STUDENT s ON s.student_id = m.student_id
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            WHERE ${where} ORDER BY s.lname COLLATE NOCASE, s.fname COLLATE NOCASE
            LIMIT ? OFFSET ?
        `).all(...bindings, limit, (page - 1) * limit);
        res.json({ items, page, limit, total });
    });

    app.post('/api/admin/clubs', ...adminMutation((req, res) => {
        const values = normalizeClub(req.body);
        const result = db.prepare(`
            INSERT INTO CLUB (
                club_name, description, category, founding_year, founder_name,
                president_name, president_email, president_phone, mission, contact_email, contact_phone,
                logo_path, banner_path
            ) VALUES (
                @club_name, @description, @category, @founding_year, @founder_name,
                @president_name, @president_email, @president_phone, @mission, @contact_email, @contact_phone,
                @logo_path, @banner_path
            )
        `).run(values);
        audit(req.session.user, 'admin.club.create', 'club', result.lastInsertRowid);
        res.status(201).json({ club_id: Number(result.lastInsertRowid) });
    }));
    app.patch('/api/admin/clubs/:id', ...adminMutation((req, res) => {
        const values = normalizeClub(req.body);
        const existing = db.prepare('SELECT logo_path, banner_path FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!existing) throw new HttpError(404, 'Club not found.');
        const result = db.prepare(`
            UPDATE CLUB SET club_name = @club_name, description = @description, category = @category,
                founding_year = @founding_year, founder_name = @founder_name,
                president_name = @president_name, president_email = @president_email,
                president_phone = @president_phone, mission = @mission,
                contact_email = @contact_email, contact_phone = @contact_phone,
                logo_path = @logo_path, banner_path = @banner_path
            WHERE club_id = @club_id
        `).run({ ...values, club_id: Number(req.params.id) });
        if (!result.changes) throw new HttpError(404, 'Club not found.');
        if (existing.logo_path !== values.logo_path) removeUnusedClubImage(existing.logo_path);
        if (existing.banner_path !== values.banner_path) removeUnusedClubImage(existing.banner_path);
        audit(req.session.user, 'admin.club.update', 'club', req.params.id);
        res.json({ message: 'Club updated.' });
    }));
    app.delete('/api/admin/clubs/:id', ...adminMutation((req, res) => {
        const eventCount = db.prepare('SELECT COUNT(*) AS count FROM EVENT WHERE club_id = ?').get(req.params.id).count;
        if (eventCount) throw new HttpError(409, 'Move or delete this club’s events before deleting the club.');
        const club = db.prepare('SELECT logo_path, banner_path FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!club) throw new HttpError(404, 'Club not found.');
        const result = db.prepare('DELETE FROM CLUB WHERE club_id = ?').run(req.params.id);
        if (!result.changes) throw new HttpError(404, 'Club not found.');
        removeUnusedClubImage(club.logo_path);
        removeUnusedClubImage(club.banner_path);
        audit(req.session.user, 'admin.club.delete', 'club', req.params.id);
        res.status(204).end();
    }));

    function recordEventScheduleConflicts(eventId, event) {
        if (event.status !== 'published') return;
        const candidates = db.prepare(`
            SELECT event_id, event_name, event_date, start_time, end_date, end_time, timezone,
                location, organizer, organizer_id
            FROM EVENT
            WHERE event_id != ? AND status = 'published'
              AND event_date <= date(?, '+2 day')
              AND COALESCE(end_date, event_date) >= date(?, '-2 day')
        `).all(eventId, event.end_date, event.event_date);
        const createdAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
        for (const candidate of candidates) {
            if (!eventIntervalsOverlap(event, candidate)) continue;
            const venueMatches = event.location.trim().toLocaleLowerCase() === candidate.location.trim().toLocaleLowerCase();
            const organizerMatches = event.organizer_id && event.organizer_id === candidate.organizer_id;
            const eventA = Math.min(eventId, candidate.event_id);
            const eventB = Math.max(eventId, candidate.event_id);
            if (venueMatches) {
                db.prepare(`
                    INSERT OR IGNORE INTO SCHEDULE_CONFLICTS
                        (event_a_id, event_b_id, subject_role, subject_id, severity, detected_at, notified_at)
                    VALUES (?, ?, 'venue', ?, 'high', ?, ?)
                `).run(eventA, eventB, event.location.trim().toLocaleLowerCase(), createdAt, createdAt);
                for (const organizerId of new Set([event.organizer_id, candidate.organizer_id].filter(Boolean))) {
                    createNotification(db, {
                        recipientRole: 'organizer',
                        recipientId: organizerId,
                        type: 'scheduling_alert',
                        message: `Scheduling alert: ${event.event_name} overlaps another event using venue ${event.location}. Review both schedules.`,
                        eventId,
                        dedupeKey: `venue-conflict:${eventA}:${eventB}:${organizerId}`,
                    });
                }
            }
            if (organizerMatches) {
                db.prepare(`
                    INSERT OR IGNORE INTO SCHEDULE_CONFLICTS
                        (event_a_id, event_b_id, subject_role, subject_id, severity, detected_at, notified_at)
                    VALUES (?, ?, 'organizer', ?, 'high', ?, ?)
                `).run(eventA, eventB, String(event.organizer_id), createdAt, createdAt);
                createNotification(db, {
                    recipientRole: 'organizer',
                    recipientId: event.organizer_id,
                    type: 'scheduling_alert',
                    message: `Scheduling alert: ${event.event_name} overlaps another event assigned to you.`,
                    eventId,
                    dedupeKey: `organizer-conflict:${eventA}:${eventB}:${event.organizer_id}`,
                });
            }
        }
    }

    function eventScheduleChanged(previous, next) {
        const previousSchedule = {
            event_date: previous.event_date,
            end_date: previous.end_date || previous.event_date,
            start_time: previous.start_time || '09:00',
            end_time: previous.end_time || '10:00',
            timezone: previous.timezone || 'Asia/Kolkata',
            location: previous.location,
        };
        const nextSchedule = {
            event_date: next.event_date,
            end_date: next.end_date || next.event_date,
            start_time: next.start_time || '09:00',
            end_time: next.end_time || '10:00',
            timezone: next.timezone || 'Asia/Kolkata',
            location: next.location,
        };
        return Object.keys(previousSchedule).some(key => previousSchedule[key] !== nextSchedule[key]);
    }

    function eventScheduleSummary(event) {
        const endDate = event.end_date || event.event_date;
        const endDateLabel = endDate === event.event_date ? '' : ` through ${endDate}`;
        return `${event.event_date}${endDateLabel}, ${event.start_time || '09:00'}–${event.end_time || '10:00'} ${event.timezone || 'Asia/Kolkata'} at ${event.location}`;
    }

    function notifyEventScheduleChange(eventId, previous, event) {
        if (previous.status !== 'published' || event.status !== 'published' || !eventScheduleChanged(previous, event)) return;
        const registrations = db.prepare(`
            SELECT DISTINCT r.student_id
            FROM REGISTRATION r
            JOIN STUDENT s ON s.student_id = r.student_id
            WHERE r.event_id = ? AND r.status IN ('confirmed', 'waitlisted', 'promotion_pending')
              AND s.account_status = 'active' AND s.password_hash IS NOT NULL
        `).all(eventId);
        const changeId = crypto.randomUUID();
        const message = `Schedule update for ${event.event_name}: ${eventScheduleSummary(previous)} → ${eventScheduleSummary(event)}.`;
        for (const registration of registrations) {
            createNotification(db, {
                recipientRole: 'student',
                recipientId: registration.student_id,
                type: 'event_schedule_changed',
                category: 'event_announcements',
                message,
                eventId,
                link: `/events/${eventId}`,
                dedupeKey: `event-schedule:${eventId}:${changeId}:${registration.student_id}`,
            });
        }
    }

    function saveEvent(eventId, event, previous = null) {
        const save = db.transaction(() => {
            if (eventId) {
                const confirmedCount = db.prepare(`
                    SELECT COUNT(*) AS count FROM REGISTRATION
                    WHERE event_id = ? AND status IN ('confirmed', 'promotion_pending')
                `).get(eventId).count;
                if (event.capacity < confirmedCount) {
                    throw new HttpError(400, 'Capacity cannot be lower than the number of confirmed registrations.');
                }
                db.prepare(`
                    UPDATE EVENT SET event_name = ?, event_date = ?, end_date = ?, start_time = ?,
                        end_time = ?, timezone = ?, location = ?, club_id = ?, description = ?,
                        organizer_id = ?, category = ?, organizer = ?, entry_fee = ?, capacity = ?,
                        registration_opens_at = ?, registration_closes_at = ?, status = ?
                    WHERE event_id = ?
                `).run(
                    event.event_name, event.event_date, event.end_date, event.start_time, event.end_time,
                    event.timezone, event.location, event.club_id, event.description, event.organizer_id,
                    event.category, event.organizer, event.entry_fee, event.capacity, event.registration_opens_at,
                    event.registration_closes_at, event.status, eventId,
                );
                if (previous) notifyEventScheduleChange(eventId, previous, event);
            } else {
                const result = db.prepare(`
                    INSERT INTO EVENT
                        (event_name, event_date, end_date, start_time, end_time, timezone, location,
                         club_id, description, organizer_id, category, organizer, entry_fee, capacity,
                         registration_opens_at, registration_closes_at, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    event.event_name, event.event_date, event.end_date, event.start_time, event.end_time,
                    event.timezone, event.location, event.club_id, event.description, event.organizer_id,
                    event.category, event.organizer, event.entry_fee, event.capacity, event.registration_opens_at,
                    event.registration_closes_at, event.status,
                );
                eventId = Number(result.lastInsertRowid);
            }
            recordEventScheduleConflicts(eventId, event);
        });
        save.immediate();
        return eventId;
    }

    app.post('/api/admin/events', ...eventManagerMutation((req, res) => {
        const body = normalizeEvent(req.body);
        if (!db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(body.club_id)) throw new HttpError(400, 'Select an existing club.');
        assertCanManageClub(req.session.user, body.club_id);
        const eventId = saveEvent(null, body);
        processOpenEventAnnouncements();
        audit(req.session.user, 'admin.event.create', 'event', eventId, JSON.stringify({
            status: body.status,
            entry_fee: body.entry_fee,
            capacity: body.capacity,
        }));
        res.status(201).json({ event_id: eventId });
    }));
    app.patch('/api/admin/events/:id', ...eventManagerMutation((req, res) => {
        const existing = db.prepare('SELECT * FROM EVENT WHERE event_id = ?').get(req.params.id);
        if (!existing) throw new HttpError(404, 'Event not found.');
        assertCanManageClub(req.session.user, existing.club_id);
        const body = normalizeEvent(req.body, existing);
        if (!db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(body.club_id)) throw new HttpError(400, 'Select an existing club.');
        assertCanManageClub(req.session.user, body.club_id);
        saveEvent(Number(req.params.id), body, existing);
        processOpenEventAnnouncements();
        audit(req.session.user, 'admin.event.update', 'event', req.params.id, JSON.stringify({
            status: body.status,
            entry_fee: body.entry_fee,
            capacity: body.capacity,
        }));
        res.json({ message: 'Event updated.' });
    }));
    function cancelEvent(eventId, event) {
        if (event.status === 'draft') {
            const result = db.prepare('UPDATE EVENT SET status = ? WHERE event_id = ?').run('cancelled', eventId);
            if (!result.changes) throw new HttpError(404, 'Event not found.');
        } else if (event.status === 'published') {
            const cancel = db.transaction(() => {
                db.prepare('UPDATE EVENT SET status = ? WHERE event_id = ?').run('cancelled', eventId);
                const affected = db.prepare(`
                    SELECT reg_id, student_id, status FROM REGISTRATION
                    WHERE event_id = ? AND status IN ('confirmed', 'waitlisted', 'promotion_pending')
                `).all(eventId);
                db.prepare(`
                    UPDATE REGISTRATION SET status = 'cancelled', promotion_expires_at = NULL,
                        waitlist_position = NULL, updated_at = CURRENT_TIMESTAMP
                    WHERE event_id = ? AND status IN ('confirmed', 'waitlisted', 'promotion_pending')
                `).run(eventId);
                for (const registration of affected) {
                    if (registration.status === 'waitlisted' || registration.status === 'promotion_pending') {
                        db.prepare(`
                            INSERT INTO WAITLIST_HISTORY (registration_id, student_id, event_id, action)
                            VALUES (?, ?, ?, 'cancelled')
                        `).run(registration.reg_id, registration.student_id, eventId);
                    }
                    createNotification(db, {
                        recipientRole: 'student',
                        recipientId: registration.student_id,
                        type: 'event_cancelled',
                        message: `${event.event_name} has been cancelled by its organizer.`,
                        eventId,
                        dedupeKey: `event-cancelled:${eventId}:${registration.student_id}`,
                    });
                }
            });
            cancel.immediate();
        } else {
            throw new HttpError(409, 'Completed or cancelled events cannot be deleted.');
        }
    }

    app.delete('/api/admin/events/:id', ...eventManagerMutation((req, res) => {
        const eventId = Number(req.params.id);
        const event = db.prepare('SELECT event_name, status, club_id FROM EVENT WHERE event_id = ?').get(eventId);
        if (!event) throw new HttpError(404, 'Event not found.');
        assertCanManageClub(req.session.user, event.club_id);
        cancelEvent(eventId, event);
        audit(req.session.user, 'admin.event.cancel', 'event', eventId);
        res.status(204).end();
    }));
    app.patch('/api/admin/events/:id/status', ...eventManagerMutation((req, res) => {
        const body = validate(z.object({ status: z.enum(['published', 'cancelled', 'completed']) }), req.body);
        const eventId = Number(req.params.id);
        const event = db.prepare('SELECT event_name, status, club_id, event_date, end_date, start_time, end_time, timezone, location, organizer, organizer_id, entry_fee, capacity, registration_opens_at, registration_closes_at FROM EVENT WHERE event_id = ?').get(eventId);
        if (!event) throw new HttpError(404, 'Event not found.');
        assertCanManageClub(req.session.user, event.club_id);
        if (body.status === 'cancelled') {
            cancelEvent(eventId, event);
        } else {
            const updated = db.prepare('UPDATE EVENT SET status = ? WHERE event_id = ?').run(body.status, eventId);
            if (!updated.changes) throw new HttpError(404, 'Event not found.');
            if (body.status === 'published') recordEventScheduleConflicts(eventId, { ...event, event_name: event.event_name, status: 'published' });
        }
        processOpenEventAnnouncements();
        audit(req.session.user, `admin.event.${body.status}`, 'event', eventId);
        res.json({ status: body.status });
    }));
    app.delete('/api/admin/registrations/:id', ...eventManagerMutation((req, res) => {
        const registration = db.prepare(`
            SELECT r.student_id, e.club_id FROM REGISTRATION r
            JOIN EVENT e ON e.event_id = r.event_id WHERE r.reg_id = ?
        `).get(req.params.id);
        if (!registration) throw new HttpError(404, 'Registration not found.');
        assertCanManageClub(req.session.user, registration.club_id);
        registrationService.cancel({
            studentId: registration.student_id,
            registrationId: Number(req.params.id),
            actor: req.session.user,
        });
        res.status(204).end();
    }));

    // Compatibility routes retain old integrations without exposing private data.
    app.get('/api/students', requireAdmin, (req, res) => {
        const items = db.prepare(`
            SELECT ${studentColumns} FROM STUDENT s
            LEFT JOIN DEPARTMENTS d ON d.department_code = s.department_code
            ORDER BY s.student_id
        `).all();
        res.json(items.map(serializeStudent));
    });
    app.post('/api/students', ...adminMutation((req, res) => {
        const body = createStudent(req.body);
        const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
        if (!body.phone) throw new HttpError(400, 'Enter a valid phone number for the new student.');
        const result = db.prepare('INSERT INTO STUDENT (fname, lname, year, branch, department_code, phone) VALUES (?, ?, ?, ?, ?, ?)')
            .run(body.fname, body.lname, body.year, department.department_name, department.department_code, body.phone);
        audit(req.session.user, 'admin.student.create', 'student', result.lastInsertRowid);
        res.status(201).json({ message: 'Student added', student_id: Number(result.lastInsertRowid) });
    }));
    app.put('/api/students/:id', ...adminMutation((req, res) => {
        const body = createStudent(req.body);
        const department = DEPARTMENTS.find(item => item.department_code === body.department_code);
        const phoneClause = body.phone ? 'phone = ?, ' : '';
        const phoneBindings = body.phone ? [body.phone] : [];
        const result = db.prepare(`
            UPDATE STUDENT SET fname = ?, lname = ?, year = ?, branch = ?, department_code = ?, ${phoneClause}updated_at = CURRENT_TIMESTAMP
            WHERE student_id = ?
        `).run(body.fname, body.lname, body.year, department.department_name, department.department_code, ...phoneBindings, req.params.id);
        if (!result.changes) throw new HttpError(404, 'Student not found.');
        audit(req.session.user, 'admin.student.update', 'student', req.params.id);
        res.json({ message: 'Student updated' });
    }));
    app.delete('/api/students/:id', ...adminMutation((req, res) => {
        const result = db.prepare('DELETE FROM STUDENT WHERE student_id = ?').run(req.params.id);
        if (!result.changes) throw new HttpError(404, 'Student not found.');
        audit(req.session.user, 'admin.student.delete', 'student', req.params.id);
        res.json({ message: 'Student deleted' });
    }));
    const legacyClubDefaults = {
        description: 'No description provided.',
        category: 'Other',
        founding_year: null,
        founder_name: '',
        president_name: 'Club President',
        president_email: 'club@example.com',
        president_phone: '00000',
        mission: '',
        contact_email: '',
        contact_phone: '',
        logo_path: null,
        banner_path: null,
    };
    const definedClubValues = values => Object.fromEntries(
        Object.entries(values).filter(([, value]) => value !== undefined),
    );
    app.post('/api/clubs', ...adminMutation((req, res) => {
        const values = validate(clubSchema.partial().extend({ club_name: clubSchema.shape.club_name }), req.body);
        const body = normalizeClub({ ...legacyClubDefaults, ...definedClubValues(values) });
        const result = db.prepare(`
            INSERT INTO CLUB (
                club_name, description, category, founding_year, founder_name,
                president_name, president_email, president_phone, mission, contact_email, contact_phone,
                logo_path, banner_path
            ) VALUES (
                @club_name, @description, @category, @founding_year, @founder_name,
                @president_name, @president_email, @president_phone, @mission, @contact_email, @contact_phone,
                @logo_path, @banner_path
            )
        `).run(body);
        audit(req.session.user, 'admin.club.create', 'club', result.lastInsertRowid);
        res.status(201).json({ message: 'Club added', club_id: Number(result.lastInsertRowid) });
    }));
    app.put('/api/clubs/:id', ...adminMutation((req, res) => {
        const existing = db.prepare('SELECT * FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!existing) throw new HttpError(404, 'Club not found.');
        const values = validate(clubSchema.partial().extend({ club_name: clubSchema.shape.club_name }), req.body);
        const body = normalizeClub({
            ...legacyClubDefaults,
            ...existing,
            description: existing.description || legacyClubDefaults.description,
            founder_name: existing.founder_name || '',
            president_name: existing.president_name || legacyClubDefaults.president_name,
            president_email: existing.president_email || legacyClubDefaults.president_email,
            president_phone: existing.president_phone || legacyClubDefaults.president_phone,
            contact_email: existing.contact_email || '',
            contact_phone: existing.contact_phone || '',
            ...definedClubValues(values),
        });
        const result = db.prepare(`
            UPDATE CLUB SET club_name = @club_name, description = @description, category = @category,
                founding_year = @founding_year, founder_name = @founder_name,
                president_name = @president_name, president_email = @president_email,
                president_phone = @president_phone, mission = @mission,
                contact_email = @contact_email, contact_phone = @contact_phone,
                logo_path = @logo_path, banner_path = @banner_path
            WHERE club_id = @club_id
        `).run({ ...body, club_id: Number(req.params.id) });
        if (!result.changes) throw new HttpError(404, 'Club not found.');
        if (existing.logo_path !== body.logo_path) removeUnusedClubImage(existing.logo_path);
        if (existing.banner_path !== body.banner_path) removeUnusedClubImage(existing.banner_path);
        audit(req.session.user, 'admin.club.update', 'club', req.params.id);
        res.json({ message: 'Club updated' });
    }));
    app.delete('/api/clubs/:id', ...adminMutation((req, res) => {
        const eventCount = db.prepare('SELECT COUNT(*) AS count FROM EVENT WHERE club_id = ?').get(req.params.id).count;
        if (eventCount) throw new HttpError(409, 'Move or delete this club’s events before deleting the club.');
        const club = db.prepare('SELECT logo_path, banner_path FROM CLUB WHERE club_id = ?').get(req.params.id);
        if (!club) throw new HttpError(404, 'Club not found.');
        const result = db.prepare('DELETE FROM CLUB WHERE club_id = ?').run(req.params.id);
        if (!result.changes) throw new HttpError(404, 'Club not found.');
        removeUnusedClubImage(club.logo_path);
        removeUnusedClubImage(club.banner_path);
        audit(req.session.user, 'admin.club.delete', 'club', req.params.id);
        res.json({ message: 'Club deleted' });
    }));
    app.post('/api/events', ...eventManagerMutation((req, res) => {
        const body = normalizeEvent(req.body);
        if (!db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(body.club_id)) throw new HttpError(400, 'Select an existing club.');
        assertCanManageClub(req.session.user, body.club_id);
        const eventId = saveEvent(null, body);
        processOpenEventAnnouncements();
        audit(req.session.user, 'admin.event.create', 'event', eventId);
        res.status(201).json({ message: 'Event added', event_id: eventId });
    }));
    app.put('/api/events/:id', ...eventManagerMutation((req, res) => {
        const existing = db.prepare('SELECT * FROM EVENT WHERE event_id = ?').get(req.params.id);
        if (!existing) throw new HttpError(404, 'Event not found.');
        const body = normalizeEvent(req.body, existing);
        if (!db.prepare('SELECT club_id FROM CLUB WHERE club_id = ?').get(body.club_id)) throw new HttpError(400, 'Select an existing club.');
        assertCanManageClub(req.session.user, existing.club_id);
        assertCanManageClub(req.session.user, body.club_id);
        saveEvent(Number(req.params.id), body, existing);
        processOpenEventAnnouncements();
        audit(req.session.user, 'admin.event.update', 'event', req.params.id);
        res.json({ message: 'Event updated' });
    }));
    app.delete('/api/events/:id', ...eventManagerMutation((req, res) => {
        const eventId = Number(req.params.id);
        const event = db.prepare('SELECT event_name, status, club_id FROM EVENT WHERE event_id = ?').get(eventId);
        if (!event) throw new HttpError(404, 'Event not found or cannot be cancelled.');
        assertCanManageClub(req.session.user, event.club_id);
        try {
            cancelEvent(eventId, event);
        } catch (error) {
            if (error instanceof HttpError && error.status === 409) {
                throw new HttpError(404, 'Event not found or cannot be cancelled.');
            }
            throw error;
        }
        audit(req.session.user, 'admin.event.cancel', 'event', eventId);
        res.json({ message: 'Event cancelled' });
    }));
    app.get('/api/registrations', requireAdmin, (req, res) => {
        const rows = db.prepare(`
            SELECT r.reg_id, r.student_id, r.event_id, r.entry_fee, s.fname || ' ' || s.lname AS student_name,
                s.usn, s.email, e.event_name, c.club_name
            FROM REGISTRATION r JOIN STUDENT s ON s.student_id = r.student_id
            JOIN EVENT e ON e.event_id = r.event_id JOIN CLUB c ON c.club_id = e.club_id ORDER BY r.reg_id
        `).all();
        res.json(rows);
    });
    app.post('/api/registrations', ...adminMutation((req, res) => {
        const body = validate(z.object({
            student_id: z.coerce.number().int().positive(),
            ...registrationSchema.shape,
        }), req.body);
        if (!db.prepare('SELECT student_id FROM STUDENT WHERE student_id = ?').get(body.student_id)) throw new HttpError(404, 'Student not found.');
        const result = registrationService.register({
            studentId: body.student_id,
            eventId: body.event_id,
            allowConflicts: body.allow_conflicts,
        });
        if (result.conflict) throw new HttpError(409, 'This student has an overlapping event registration.');
        audit(req.session.user, 'admin.registration.create', 'registration', result.registrationId, JSON.stringify({
            status: result.status,
            waitlist_position: result.position,
        }));
        res.status(201).json({ message: 'Registration added', reg_id: result.registrationId, status: result.status });
    }));
    app.delete('/api/registrations/:id', ...adminMutation((req, res) => {
        const registration = db.prepare('SELECT student_id FROM REGISTRATION WHERE reg_id = ?').get(req.params.id);
        if (!registration) throw new HttpError(404, 'Registration not found.');
        registrationService.cancel({
            studentId: registration.student_id,
            registrationId: Number(req.params.id),
            actor: req.session.user,
        });
        res.json({ message: 'Registration cancelled' });
    }));
    app.get('/api/dashboard', requireAdmin, (req, res) => {
        res.json({
            students: db.prepare('SELECT COUNT(*) AS count FROM STUDENT').get().count,
            clubs: db.prepare('SELECT COUNT(*) AS count FROM CLUB').get().count,
            events: db.prepare('SELECT COUNT(*) AS count FROM EVENT').get().count,
            registrations: db.prepare('SELECT COUNT(*) AS count FROM REGISTRATION').get().count,
        });
    });
    app.post('/api/login', (_req, _res, next) => next(new HttpError(410, 'Use the administrator email sign-in endpoint.')));

    app.use('/api', (req, res, next) => next(new HttpError(404, 'API endpoint not found.')));
    app.use((error, req, res, _next) => {
        if (res.headersSent) return;
        if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
        if (error?.status === 404) return res.status(404).json({ error: 'The requested file was not found.' });
        if (error instanceof multer.MulterError) {
            const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            return res.status(status).json({ error: status === 413 ? 'Image files must be 5 MB or smaller.' : 'The image upload could not be processed.' });
        }
        if (Number.isInteger(error?.status) && error?.code) {
            return res.status(error.status).json({ error: error.message, code: error.code });
        }
        if (error?.code === 'SQLITE_CONSTRAINT_TRIGGER') {
            const messages = {
                ACTIVE_REGISTRATION_EXISTS: 'You are already registered for this event.',
                EVENT_CAPACITY_REACHED: 'The event is full. Try registering again to join its waitlist.',
                CAPACITY_BELOW_REGISTRATIONS: 'Capacity cannot be lower than the number of confirmed registrations.',
                INVALID_EVENT_STATUS_TRANSITION: 'This event status transition is not allowed.',
            };
            const message = messages[error.message];
            if (message) return res.status(409).json({ error: message });
        }
        if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' || error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
            return res.status(409).json({ error: 'That USN or email is already in use.' });
        }
        if (error?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
            return res.status(409).json({ error: 'This record is linked to other campus records.' });
        }
        if (error?.name === 'ZodError') return res.status(400).json({ error: 'Check the submitted information and try again.' });
        console.error(`Unhandled API error ${req.method} ${req.path}: ${error?.code || error?.name || 'Error'}`);
        return res.status(500).json({ error: 'The request could not be completed.' });
    });

    return {
        app,
        sessionStore,
        processExpiredPromotions: () => registrationService.processExpiredPromotions(),
        processDueNotifications: () => {
            cleanupOrphanClubImages();
            processOpenEventAnnouncements();
            processDueEventReminders();
        },
    };
}

module.exports = { createApp, DEFAULT_USN_PATTERN };
