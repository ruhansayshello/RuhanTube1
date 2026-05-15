const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ytdlpPath = process.env.NODE_ENV === 'production' 
  ? path.join(__dirname, 'bin', 'yt-dlp') 
  : 'yt-dlp';

const YT_DLP_PATHS = [
  '/usr/local/bin/yt-dlp',
  '/usr/bin/yt-dlp',
  path.join(process.env.HOME || '/root', '.local/bin/yt-dlp')
];

function findYtDlp() {
  for (const p of YT_DLP_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  try {
    return execSync('which yt-dlp').toString().trim();
  } catch {
    return null;
  }
}

const ytDlpPath = findYtDlp();

if (!ytDlpPath) {
  console.error('ERROR: yt-dlp not found. Install it:');
  console.error('  sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp');
  console.error('  sudo chmod a+rx /usr/local/bin/yt-dlp');
  process.exit(1);
}

console.log(`[scraper] Using yt-dlp at: ${ytDlpPath}`);

const BASE_FLAGS = ['--quiet', '--no-warnings', '--no-playlist', '--ignore-errors'];

function spawnYtDlp(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ytDlpPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 50 * 1024 * 1024
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', code => {
      if (code === 0) {
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error(`Invalid JSON from yt-dlp:\n${stderr.slice(0, 500)}`)); }
      } else {
        reject(new Error(`yt-dlp exited code ${code}:\n${stderr.slice(0, 500)}`));
      }
    });
    proc.on('error', reject);
  });
}

async function search(query, page = 1) {
  const start = (page - 1) * 20 + 1;
  const end = page * 20;
  return new Promise((resolve, reject) => {
    const proc = spawn(ytDlpPath, [
      `ytsearch200:${query}`,
      ...BASE_FLAGS,
      '--flat-playlist',
      '--playlist-items', `${start}-${end}`,
      '--print', '%()j',
      '--skip-download'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', code => {
      if (code > 1) return reject(new Error(`yt-dlp exited code ${code}:\n${stderr.slice(0, 500)}`));
      const results = [];
      for (const line of stdout.trim().split('\n')) {
        if (!line) continue;
        try {
          const v = JSON.parse(line);
          results.push({
            id: v.id,
            title: v.title || 'Untitled',
            thumbnail: v.thumbnail || v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
            uploader: v.uploader || v.channel || 'Unknown',
            channel_id: v.channel_id || v.uploader_id || '',
            duration: v.duration || 0,
            view_count: v.view_count || 0,
            upload_date: v.upload_date || '',
            description: v.description ? v.description.slice(0, 300) : '',
            url: `https://www.youtube.com/watch?v=${v.id}`
          });
        } catch (e) { /* skip malformed lines */ }
      }
      resolve(results);
    });
    proc.on('error', reject);
  });
}

async function getInfo(videoUrl) {
  const data = await spawnYtDlp([
    videoUrl,
    ...BASE_FLAGS,
    '--skip-download',
    '-f', 'best[ext=mp4]/best',
    '--dump-single-json'
  ]);
  return {
    id: data.id,
    title: data.title || 'Untitled',
    description: data.description || '',
    thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${data.id}/hqdefault.jpg`,
    uploader: data.uploader || data.channel || 'Unknown',
    channel_id: data.uploader_id || data.channel_id || '',
    duration: data.duration || 0,
    view_count: data.view_count || 0,
    upload_date: data.upload_date || '',
    formats: data.formats || [],
    url: `https://www.youtube.com/watch?v=${data.id}`
  };
}

function streamVideo(videoUrl, quality = '720', accessToken = null) {
  const height = quality === '480' ? '480' : '720';
  const args = [
    videoUrl,
    ...BASE_FLAGS,
    '-o', '-',
    '-f', `best[ext=mp4][height<=${height}]`,
    '--recode-video', 'mp4'
  ];
  if (accessToken) args.push('--add-header', `Authorization: Bearer ${accessToken}`);
  return spawn(ytDlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function downloadStream(videoUrl, accessToken = null) {
  const args = [
    videoUrl,
    ...BASE_FLAGS,
    '-o', '-',
    '-f', 'best[ext=mp4][height<=720]',
    '--recode-video', 'mp4'
  ];
  if (accessToken) args.push('--add-header', `Authorization: Bearer ${accessToken}`);
  return spawn(ytDlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function getDirectUrl(videoUrl) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ytDlpPath, [
      videoUrl,
      ...BASE_FLAGS,
      '-f', 'best[ext=mp4][height<=480]',
      '--get-url'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    proc.stdout.on('data', d => stdout += d.toString());
    proc.on('close', code => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`getDirectUrl failed with code ${code}`));
    });
    proc.on('error', reject);
  });
}

async function getChannelVideos(channelId, limit = 5) {
  const data = await spawnYtDlp([
    `https://www.youtube.com/channel/${channelId}/videos`,
    ...BASE_FLAGS,
    '--flat-playlist',
    '--playlist-end', String(limit),
    '--skip-download'
  ]);
  return (data.entries || []).filter(v => v).map(v => ({
    id: v.id,
    title: v.title || 'Untitled',
    thumbnail: v.thumbnail || v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
    uploader: v.uploader || data.uploader || 'Unknown',
    channel_id: v.channel_id || channelId,
    duration: v.duration || 0,
    view_count: v.view_count || 0,
    upload_date: v.upload_date || '',
    url: `https://www.youtube.com/watch?v=${v.id}`
  }));
}

module.exports = { ytDlpPath, search, getInfo, streamVideo, downloadStream, getDirectUrl, getChannelVideos };
