'use strict';

// Keep experimental mode compression and fast Grbl/Smoothie streaming disabled.
// Neither batching strategy has a verified acknowledgment contract. Keep the
// current one-line writes, including modal words, until that is established.
const optimizeGcode = false;
const new_grbl_buffer = false;
const smoothie_buffer = false;

module.exports = function createQueue({ config, sockets, send, action, writeLog }) {
  const lines = [];
  const outstanding = [];
  const jobs = [];
  let sent = 0, acknowledged = 0, used = 0;
  let firmware, capacity, counter;
  let paused = false, failed = false, waitingForPosition = false;

  function configure(name, type) {
    if (firmware === name) return;
    firmware = name;
    // Grbl measures bytes (default 128). Smoothie normally sends one line
    // (experimental buffered mode used 64 characters). TinyG and RepRap
    // measure lines to send before waiting for ok (defaults 24 and 2).
    if (name === 'grbl') capacity = config.grblBufferSize;
    else if (name === 'smoothie') capacity = 1;
    else if (name === 'tinyg') capacity = config.tinygBufferSize;
    else if (name === 'reprapfirmware' && type !== 'esp8266') capacity = 5;
    else capacity = config.reprapBufferSize;
    pump();
  }

  function clear() {
    // Dump the queue, outstanding buffer sizes, TinyG/RepRap credits and
    // job counters together. A dropped connection must never resume a job.
    clearInterval(counter);
    counter = undefined;
    jobs.length = lines.length = outstanding.length = 0;
    sent = acknowledged = used = 0;
    paused = failed = waitingForPosition = false;
  }

  function add(line) {
    // Some internal callers already include a trailing newline.
    for (const part of line.split(/\r?\n/)) {
      if (part.trim()) lines.push(part);
    }
  }

  function enqueue(data, job = false, address) {
    if (typeof data !== 'string' || !data) return;
    if (failed) {
      sockets.emit('error', 'Queue stopped after a controller error. Clear the queue before sending more commands.');
      return;
    }
    const start = lines.length;
    for (const raw of data.split('\n')) {
      // Remove everything after ; = comment. Jobs, macros and single commands
      // must all use the same whitespace and empty-line rules.
      let line = raw.split(';', 1)[0].trim();
      if (job && optimizeGcode && /^(G[0-3]|[XYZA])/.test(line)) line = line.replace(/\s+/g, '');
      if (!line) continue;
      if (firmware && cost(line + '\n') > capacity) {
        const number = lines.length - start + 1;
        lines.length = start;
        sockets.emit('error', 'Command exceeds controller buffer at line ' + number);
        return;
      }
      lines.push(line);
    }
    if (lines.length === start) return;
    if (job) jobs.push({ data, address, start, end: lines.length });
    pump();
  }

  function startJob(job) {
    job.started = new Date();
    // Send qCount only when a job is running, every 500 ms.
    counter = setInterval(() => {
      if (jobs[0] === job) sockets.emit('qCount', lines.length - acknowledged);
    }, 500);
    sockets.emit('runStatus', 'running');
    action(config.jobOnStart); // Run before job starts.
  }

  function cost(line) {
    return firmware === 'grbl' ? Buffer.byteLength(line) : 1;
  }

  // Keep non-job requests in wire order. A status query's ok cannot advance
  // a queued job or release buffer space owned by a different command.
  function request(line) {
    const size = cost(line);
    if (!send(line)) return false;
    outstanding.push({ size, queued: false });
    used += size;
    return true;
  }

  function queryPosition() {
    if (!waitingForPosition && used < capacity && !failed) {
      waitingForPosition = request(firmware === 'tinyg' ? '{"sr":null}\n' : 'M114\n');
    }
  }

  function pump() {
    if (!firmware || paused || failed) return;
    const job = jobs[0];
    // A job owns its hooks until the last acknowledgment. Keep later work
    // queued, even when there is room left in the controller's buffer.
    const end = job?.end ?? lines.length;
    let batch = '';
    while (sent < end) {
      if (job && sent === job.start && acknowledged < job.start) break;
      const line = lines[sent] + '\n';
      const size = cost(line);
      if (size > capacity) {
        fail();
        sockets.emit('error', 'Command exceeds controller buffer at line ' + (sent + 1));
        return;
      }
      if (used + size > capacity) break; // Not enough space left in send buffer.
      if (job && sent === job.start) startJob(job);
      // Add gcode to send buffer. Fast streaming is disabled by default.
      if ((firmware === 'grbl' && new_grbl_buffer) || (firmware === 'smoothie' && smoothie_buffer)) {
        batch += line;
      } else if (!send(line)) return;
      outstanding.push({ size, queued: true });
      used += size;
      sent++;
    }
    if (batch) send(batch); // Send the buffer.
  }

  function progress(job) {
    const elapsed = (Date.now() - job.started.getTime()) / 1000;
    const done = acknowledged - job.start;
    const count = job.end - job.start;
    const speed = elapsed > 0 ? done / elapsed : 0;
    const rate = speed >= 100 ? speed.toFixed(0) : speed.toPrecision(3);
    return done + ' done of ' + count + ' (' + (100 * done / count).toFixed(1) + '%, ave. ' + rate + ' lines/s)';
  }

  function report(client) {
    const job = jobs[0];
    if (!job?.started) return;
    client.emit('runningJobStatus', 'Running job started @ ' + job.started.toLocaleTimeString() +
      ' on ' + job.started.toLocaleDateString() + ' from ' + job.address + '<br/>Queue: ' + progress(job));
  }

  function ack() {
    if (failed || !outstanding.length) return;
    const item = outstanding.shift();
    used -= item.size;
    if (item.queued) {
      acknowledged++;
      const job = jobs[0];
      if (job && acknowledged === job.end) {
        jobs.shift();
        writeLog('Job started at ' + job.started + ', finished at ' + new Date() + ': ' + progress(job), 1);
        clearInterval(counter);
        counter = undefined;
        sockets.emit('qCount', lines.length - acknowledged);
        sockets.emit('runStatus', 'finished');
        action(config.jobOnFinish); // Run once after job acknowledgment.
      } else if (job && acknowledged > job.start && (acknowledged - job.start) % 500 === 0) {
        writeLog('Done: ' + progress(job), 1);
      }
      if (acknowledged === lines.length) lines.length = sent = acknowledged = 0;
    }
    pump();
  }

  function fail() {
    if (!lines.length) {
      clear();
      return;
    }
    failed = true;
    sockets.emit('error', 'Queue stopped after a controller error. Clear the queue before sending more commands.');
    clearInterval(counter);
    counter = undefined;
  }

  return {
    configure, clear, add, enqueue, pump, request, queryPosition, ack, fail, report,
    positionReceived() { waitingForPosition = false; },
    get runningJob() { return jobs[0]?.data ?? null; },
    get length() { return lines.length - acknowledged; },
    get paused() { return paused; },
    set paused(value) { paused = value; },
    get blocked() { return failed || used >= capacity; },
  };
};
