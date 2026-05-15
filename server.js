const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieSession = require('cookie-session');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { google } = require('googleapis');
const scraper = require('./scraper');

const app = express();
const PORT = process.env.PORT || 3000;
const ytdlpPath = process.env.NODE_ENV === 'production' 
  ? path.join(__dirname, 'bin', 'yt-dlp') 
  : 'yt-dlp';
const SUBS_FILE = path.join(__dirname, 'subs.json');
const USERS_FILE = path.join(__dirname, 'users.json');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const CALLBACK_URL = process.env.CALLBACK_URL || (
  process.env.NODE_ENV === 'production'
    ? 'https://your-app-name.onrender.com/callback'
    : `http://localhost:${PORT}/callback`
);

const authStatus = (CLIENT_ID && CLIENT_SECRET) ? 'CONFIGURED ✅' : 'NOT configured ❌';

passport.use(new GoogleStrategy({
  clientID: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  callbackURL: CALLBACK_URL,
  accessType: 'offline',
  prompt: 'consent'
}, (accessToken, refreshToken, params, profile, done) => {
  const user = {
    id: profile.id,
    name: profile.displayName,
    email: profile.emails?.[0]?.value || '',
    avatar: profile.photos?.[0]?.value || '',
    accessToken,
    refreshToken,
    expiryDate: Date.now() + (params.expires_in * 1000)
  };
  // Persist to users.json for cross-restart survival
  const users = readUsers();
  users[profile.id] = user;
  writeUsers(users);
  return done(null, user);
}));

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => {
  const users = readUsers();
  done(null, users[id] || false);
});

const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'profile',
  'email'
];

function readSubs() {
  try {
    if (fs.existsSync(SUBS_FILE)) {
      return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('[subs] Error reading subs.json:', e.message);
  }
  return [];
}

function writeSubs(subs) {
  fs.writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2));
}

function readUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
  } catch (e) { console.error('[users] Error reading users.json:', e.message); }
  return {};
}

function writeUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function createOAuth2Client() {
  return new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, CALLBACK_URL);
}

async function getValidAccessToken(user) {
  if (!user || !user.accessToken) return null;
  if (user.expiryDate && Date.now() >= user.expiryDate - 300000) {
    try {
      const client = createOAuth2Client();
      client.setCredentials({
        access_token: user.accessToken,
        refresh_token: user.refreshToken
      });
      const { credentials } = await client.refreshAccessToken();
      user.accessToken = credentials.access_token;
      user.expiryDate = credentials.expiry_date;
      const users = readUsers();
      if (users[user.id]) {
        users[user.id] = user;
        writeUsers(users);
      }
      return credentials.access_token;
    } catch (err) {
      console.error('[auth] Token refresh failed:', err.message);
    }
  }
  return user.accessToken;
}

const pageCache = {};
const PENDING = {};

function preFetchNext(query, page) {
  if (page > 10) return;
  const key = `${query}:${page}`;
  if (pageCache[key] || PENDING[key]) return;
  PENDING[key] = true;
  scraper.search(query, page).then(results => {
    pageCache[key] = results;
    delete PENDING[key];
    setTimeout(() => delete pageCache[key], 60000);
  }).catch(() => { delete PENDING[key]; });
}

app.use(cookieSession({
  name: 'rutube_session',
  secret: SESSION_SECRET,
  maxAge: 30 * 24 * 60 * 60 * 1000
}));
app.use(passport.initialize());
app.use(passport.session());
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Missing query parameter ?q=' });
  const page = parseInt(req.query.page, 10) || 1;
  const key = `${query}:${page}`;
  if (pageCache[key]) {
    const results = pageCache[key];
    delete pageCache[key];
    preFetchNext(query, page + 1);
    return res.json(results);
  }
  try {
    let results = await scraper.search(query, page);
    if (!results.length && page === 1) {
      console.log(`[search] Fallback for "${query}"`);
      results = await scraper.search(query, 1);
    }
    if (!results.length) {
      console.log(`[search] Trending fallback for "${query}"`);
      results = await scraper.search('trending', page);
    }
    preFetchNext(query, page + 1);
    res.json(results);
  } catch (err) {
    console.error(`[search] Error: ${err.message}`);
    res.status(500).json({ error: 'Search failed' });
  }
});

app.get('/info', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'Missing url parameter ?url=' });
  try {
    console.log(`[info] ${url}`);
    const info = await scraper.getInfo(url);
    res.json({ ...info, streamUrl: '' });
  } catch (err) {
    console.error(`[info] Error: ${err.message}`);
    res.status(500).json({ error: 'Failed to get video info' });
  }
});

app.get('/stream', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'Missing url parameter ?url=' });
  const isShort = req.query.short === '1';
  let accessToken = null;
  if (req.isAuthenticated() && req.user.accessToken) {
    accessToken = req.user.accessToken;
  }
  console.log(`[stream] ${isShort ? '(short) ' : ''}${url}${accessToken ? ' [auth]' : ''}`);
  res.header('Content-Type', 'video/mp4');
  res.header('Transfer-Encoding', 'chunked');
  const proc = scraper.streamVideo(url, isShort ? '480' : '720', accessToken);
  proc.stdout.pipe(res);
  let errData = '';
  proc.stderr.on('data', d => errData += d.toString());
  proc.stderr.on('data', () => {});
  proc.on('error', () => { res.status(500).end(); });
  req.on('close', () => { proc.kill(); });
});

app.get('/download', async (req, res) => {
  const url = req.query.url;
  const title = req.query.title || 'video';
  if (!url) return res.status(400).json({ error: 'Missing url parameter ?url=' });
  const safeTitle = title.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  let accessToken = null;
  if (req.isAuthenticated() && req.user.accessToken) {
    accessToken = req.user.accessToken;
  }
  res.header('Content-Disposition', `attachment; filename="${safeTitle}.mp4"`);
  res.header('Content-Type', 'video/mp4');
  const proc = scraper.downloadStream(url, accessToken);
  proc.stdout.pipe(res);
  proc.stderr.on('data', () => {});
  proc.on('error', () => { res.status(500).end(); });
  req.on('close', () => { proc.kill(); });
});

app.get('/preview-url', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'Missing url' });
  try {
    const directUrl = await scraper.getDirectUrl(url);
    res.json({ url: directUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/subscriptions', (req, res) => {
  res.json(readSubs());
});

app.post('/subscribe', (req, res) => {
  const { channel_id, channel_name } = req.body;
  if (!channel_id) return res.status(400).json({ error: 'Missing channel_id' });
  const subs = readSubs();
  if (!subs.find(s => s.channel_id === channel_id)) {
    subs.push({ channel_id, channel_name: channel_name || channel_id, subscribed_at: new Date().toISOString() });
    writeSubs(subs);
    console.log(`[subscribe] ${channel_name || channel_id}`);
  }
  res.json({ success: true, subscriptions: subs });
});

app.post('/unsubscribe', (req, res) => {
  const { channel_id } = req.body;
  if (!channel_id) return res.status(400).json({ error: 'Missing channel_id' });
  let subs = readSubs();
  subs = subs.filter(s => s.channel_id !== channel_id);
  writeSubs(subs);
  console.log(`[unsubscribe] ${channel_id}`);
  res.json({ success: true, subscriptions: subs });
});

app.get('/auth/google', (req, res, next) => {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    return res.status(500).send('Google OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  }
  console.log('Attempting login with Redirect URI:', CALLBACK_URL);
  passport.authenticate('google', {
    scope: OAUTH_SCOPES,
    accessType: 'offline',
    prompt: 'consent'
  })(req, res, next);
});

app.get('/callback',
  (req, res, next) => {
    if (!req.session.regenerate) req.session.regenerate = (cb) => cb();
    if (!req.session.save) req.session.save = (cb) => cb();
    next();
  },
  passport.authenticate('google', { failureRedirect: '/' }),
  (req, res) => res.redirect('/')
);

app.get('/auth/status', (req, res) => {
  if (!req.isAuthenticated()) return res.json({ authenticated: false });
  res.json({
    authenticated: true,
    user: { id: req.user.id, name: req.user.name, email: req.user.email, avatar: req.user.avatar }
  });
});

app.get('/auth/logout', (req, res) => {
  req.logout(() => res.redirect('/'));
});

app.get('/feed', async (req, res) => {
  const subs = readSubs();
  if (!subs.length) return res.json([]);
  try {
    console.log(`[feed] Fetching videos for ${subs.length} subscriptions`);
    const results = [];
    for (const sub of subs) {
      try {
        const videos = await scraper.getChannelVideos(sub.channel_id, 5);
        results.push(...videos.map(v => ({ ...v, subscription: sub.channel_name })));
      } catch (e) {
        console.error(`[feed] Error fetching ${sub.channel_id}: ${e.message}`);
      }
    }
    results.sort((a, b) => (b.upload_date || '').localeCompare(a.upload_date || ''));
    res.json(results.slice(0, 50));
  } catch (err) {
    console.error(`[feed] Error: ${err.message}`);
    res.status(500).json({ error: 'Feed failed' });
  }
});

app.get('/my-feed', async (req, res) => {
  if (!req.isAuthenticated()) {
    return res.status(401).json({ error: 'Not authenticated. Sign in with Google first.' });
  }
  console.log('Session Token Scope Check:', req.user.accessToken ? 'Present' : 'MISSING');
  try {
    const accessToken = req.user.accessToken;
    if (!accessToken) {
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }
    console.log('Token being used:', accessToken.substring(0, 10) + '...');
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth });

    // Get user's subscriptions
    const subsRes = await youtube.subscriptions.list({
      mine: true, part: 'snippet', maxResults: 50
    });
    const items = subsRes.data.items || [];
    if (!items.length) return res.json([]);

    // Gather channel IDs and names
    const channels = items.map(s => ({
      id: s.snippet.resourceId.channelId,
      name: s.snippet.title
    }));

    // Fetch latest 5 uploads from each subscribed channel
    const results = [];
    for (const ch of channels.slice(0, 20)) {
      try {
        const searchRes = await youtube.search.list({
          channelId: ch.id,
          part: 'snippet',
          type: 'video',
          order: 'date',
          maxResults: 5
        });
        for (const v of searchRes.data.items || []) {
          if (!v.id.videoId) continue;
          results.push({
            id: v.id.videoId,
            title: v.snippet.title,
            thumbnail: v.snippet.thumbnails?.high?.url
              || v.snippet.thumbnails?.medium?.url
              || v.snippet.thumbnails?.default?.url
              || '',
            uploader: ch.name,
            channel_id: ch.id,
            duration: 0,
            view_count: 0,
            upload_date: v.snippet.publishedAt || '',
            url: `https://www.youtube.com/watch?v=${v.id.videoId}`
          });
        }
      } catch (e) {
        console.error(`[my-feed] Error for ${ch.name}: ${e.message}`);
      }
    }
    results.sort((a, b) => (b.upload_date || '').localeCompare(a.upload_date || ''));
    res.json(results.slice(0, 50));
  } catch (err) {
    console.error('[my-feed] Error:', err.message);
    res.status(500).json({ error: 'Failed to load feed' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  const displayURL = process.env.REPLIT_DEV_DOMAIN 
    ? `https://${process.env.REPLIT_DEV_DOMAIN}` 
    : (process.env.BACK4APP_URL || `http://localhost:${PORT}`);

  console.log('--------------------------------------');
  console.log('  RuhanTube Backend Running!');
  console.log(`  URL: ${displayURL}`);
  console.log('  Environment: ' + (process.env.PORT ? 'Cloud Container' : 'antiX Linux (3GB RAM)'));
  console.log('  Google Auth: ' + authStatus);
  console.log('--------------------------------------');
});