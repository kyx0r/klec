/* ytadblock.js -- YouTube adblocker userscript for surf.
 *
 * surf registers every ~/.config/surf/userscripts/*.js with the
 * WebKitUserContentManager at DOCUMENT_START in all frames, in the page's
 * own world, so these hooks are live before the first page script runs and
 * therefore before it fires its ad requests.
 *
 * Three independent layers; one failing leaves the others intact.
 *   1. network   - abort ad XHR / fetch / beacon requests.
 *   2. dom       - hide and remove ad nodes, and keep them gone.
 *   3. playback  - skip or fast-forward the ad that still plays.
 */
(function () {
	'use strict';

	if (window.__ytadblock)
		return;
	window.__ytadblock = 1;

	var HOST = location.hostname;
	var ONYTHOST = /(^|\.)(youtube(-nocookie)?\.com|youtu\.be)$/i.test(HOST);
	/* ?ytadblock=1 forces the script on any host, for local testing. */
	/* Debug channel, off unless ?ytadreport=1 is in the URL. Reports go over
	 * HTTPS because an http:// endpoint is mixed-content-blocked from https
	 * pages, which is exactly what youtube.com is; surf is run with -t so the
	 * self-signed cert is accepted. */
	var REPORT = location.href.indexOf('ytadreport=1') !== -1
	           ? 'https://127.0.0.1:8443/r' : null;
	var stats = { net: 0, dom: 0, play: 0 };
	var blocked = [];

	function report(kind, data) {
		try {
			var p = JSON.stringify({
				k: kind, h: HOST, u: location.href,
				d: data === undefined ? null : data,
				s: [ stats.net, stats.dom, stats.play ]
			});
			if (REPORT && navigator.sendBeacon)
				navigator.sendBeacon(REPORT, p);
		} catch (e) {}
	}

	/* Always report, on every host: this is the proof that surf injected the
	 * userscript at DOCUMENT_START at all. */
	report('load');

	var ACTIVE = ONYTHOST || location.href.indexOf('ytadblock=1') !== -1;
	if (!ACTIVE)
		return;

	/* ------------------------------------------------------------------ *
	 * 1. network layer
	 * ------------------------------------------------------------------ */

	/* Ad-only hosts and ad-only paths. Deliberately conservative: nothing
	 * here is needed to play a video. */
	var ADURL = [
		'/pagead/', 'youtube.com/pagead', 'doubleclick.net',
		'googlesyndication.com', 'googleadservices.com',
		'googletagservices.com', 'adservice.google', '2mdn.net',
		'/get_midroll_info', '/get_midroll', 'youtube.com/ptracking',
		'/ptracking', '/api/stats/ads', '/api/stats/ws', '/api/stats/qoe',
		'/api/stats/playback', '/api/ad_hit_play', 'youtubei/v1/get_ad',
		'/ads/segment', '/myads/', '/aclk?', '/pcs/activeview',
		'/errorTrack', '/api/stats/ablp', 'youtube.com/ad_source'
	];

	function isad(u) {
		if (!u)
			return false;
		u = String(u).toLowerCase();
		for (var i = 0; i < ADURL.length; i++)
			if (u.indexOf(ADURL[i]) !== -1)
				return true;
		return false;
	}

	function note(u) {
		stats.net++;
		if (blocked.length < 40)
			blocked.push(String(u).slice(0, 160));
		report('net', String(u).slice(0, 160));
	}

	/* XMLHttpRequest: never connect, and answer as an empty 200 so callers
	 * treat it as "no ad" instead of retrying. */
	var xopen = XMLHttpRequest.prototype.open;
	var xsend = XMLHttpRequest.prototype.send;

	/* open() always runs for real: page code calls setRequestHeader() right
	 * after open(), and an UNSENT xhr throws InvalidStateError there, which
	 * would take the rest of the page script down with it. */
	XMLHttpRequest.prototype.open = function (m, u) {
		if (isad(u)) {
			this.__ytad = 1;
			this.__ytadurl = u;
		}
		return xopen.apply(this, arguments);
	};

	XMLHttpRequest.prototype.send = function () {
		var x = this;
		if (!x.__ytad)
			return xsend.apply(x, arguments);

		note(x.__ytadurl);
		Object.defineProperty(x, 'readyState', {
			get: function () { return 4; }, configurable: true });
		Object.defineProperty(x, 'status', {
			get: function () { return 200; }, configurable: true });
		Object.defineProperty(x, 'responseText', {
			get: function () { return '{}'; }, configurable: true });
		Object.defineProperty(x, 'response', {
			get: function () { return '{}'; }, configurable: true });
		setTimeout(function () {
			x.dispatchEvent(new Event('readystatechange'));
			x.dispatchEvent(new ProgressEvent('load'));
			x.dispatchEvent(new ProgressEvent('loadend'));
		}, 0);
	};

	/* fetch: resolve empty rather than reject, for the same reason. */
	if (window.fetch) {
		var ofetch = window.fetch;
		window.fetch = function (input, init) {
			var u = (input && input.url) ? input.url : input;
			if (isad(u)) {
				note(u);
				return Promise.resolve(new Response('', {
					status: 200, statusText: ''
				}));
			}
			return ofetch.apply(this, arguments);
		};
	}

	/* beacon: swallow outright, it is fire-and-forget telemetry. */
	if (navigator.sendBeacon) {
		var ob = navigator.sendBeacon.bind(navigator);
		navigator.sendBeacon = function (u, d) {
			if (isad(u)) {
				note(u);
				return true;
			}
			return ob(u, d);
		};
	}

	/* Resource-timing sweep catches anything that slipped through. */
	function sweepresources() {
		try {
			var e = performance.getEntriesByType('resource');
			for (var i = 0; i < e.length; i++)
				if (isad(e[i].name) && blocked.indexOf(e[i].name) === -1)
					note(e[i].name);
		} catch (err) {}
	}

	/* ------------------------------------------------------------------ *
	 * 2. dom layer
	 * ------------------------------------------------------------------ */

	var ADEL = [
		'ytd-companion-slot-renderer', 'ytd-promoted-sparkles-web-renderer',
		'ytd-promoted-video-renderer', 'ytd-display-ad-renderer',
		'ytd-in-feed-ad-layout-renderer', 'ytd-ad-slot-renderer',
		'ytd-banner-promo-renderer', 'ytd-statement-banner-renderer',
		'ytd-masthead-ad-renderer', 'ytd-search-pyv-renderer',
		'#player-ads', '#masthead-ad', '.companion-ad-renderer',
		'.ytd-ad-slot-renderer', '.ytd-display-ad-renderer',
		'[id^="ad-slot"]', 'ins.ytmad',
		/* Overlay ads: a still image or text panel laid over the video with a
		 * link to the advertiser in the middle. */
		'.ytp-ad-overlay-slot', '.ytp-ad-image-overlay',
		'.ytp-ad-text-overlay', '.ytp-ad-overlay-ad-url-container',
		'.ytp-ad-overlay-subtitle-container', '.ytp-ad-overlay-title',
		'.ytp-ad-pingback'
	];
	var SEL = ADEL.join(',');

	var css = ADEL.map(function (s) { return s + '{display:none!important}'; })
	              .join('\n');

	function injectstyle() {
		if (document.getElementById('ytadblock-style') ||
		    !document.documentElement)
			return;
		var st = document.createElement('style');
		st.id = 'ytadblock-style';
		st.textContent = css;
		(document.head || document.documentElement).appendChild(st);
	}
	injectstyle();
	if (!document.getElementById('ytadblock-style'))
		document.addEventListener('DOMContentLoaded', injectstyle);

	function killads(root) {
		var nodes = (root || document).querySelectorAll(SEL);
		for (var i = 0; i < nodes.length; i++) {
			var n = nodes[i];
			if (n.__ytaddead)
				continue;
			n.__ytaddead = 1;
			stats.dom++;
			try { pressclosein(n); } catch (e) {}
			n.remove();
		}
		if (nodes.length)
			report('dom', nodes.length);
		return nodes.length;
	}

	/* YouTube builds the feed and the player incrementally, so removing at
	 * load is not enough: watch for new ad nodes for the life of the page. */
	function watch() {
		var mo = new MutationObserver(function (muts) {
			for (var i = 0; i < muts.length; i++) {
				var added = muts[i].addedNodes;
				for (var j = 0; j < added.length; j++) {
					var n = added[j];
					if (n.nodeType !== 1)
						continue;
					if (n.matches(SEL)) {
						n.__ytaddead = 1;
						stats.dom++;
						try { pressclosein(n); } catch (e) {}
						n.remove();
						report('dom', 1);
					} else if (n.querySelector(SEL)) {
						killads(n);
					}
				}
			}
		});
		mo.observe(document.documentElement, {
			childList: true, subtree: true
		});
	}
	if (document.documentElement)
		watch();
	else
		document.addEventListener('DOMContentLoaded', watch);

	/* ------------------------------------------------------------------ *
	 * 3. playback layer
	 * ------------------------------------------------------------------ */

	/* YouTube's skip control is a custom element wrapping a real <button>;
	 * clicking the host does nothing, so prefer the innermost button and fall
	 * back to a full pointer/mouse sequence on whatever is actually visible. */
	var SKIPSEL = [
		'ytp-skip-ad-button-renderer button',
		'.ytp-ad-skip-button button',
		'.ytp-ad-skip-button-modern button',
		'button.ytp-ad-skip-button',
		'button.ytp-skip-ad-button',
		'.ytp-ad-skip-button-slot button',
		'.ytp-ad-skip-button',
		'.ytp-ad-skip-button-modern',
		'.ytp-skip-ad-button'
	];

	/* Overlay ads carry no instream skip control, only a close button. */
	var OVERCLOSE = [
		'ytp-ad-overlay-close-button-renderer button',
		'ytp-ad-overlay-close-button-renderer',
		'.ytp-ad-overlay-close-button button',
		'.ytp-ad-overlay-close-button slot',
		'.ytp-ad-overlay-close-button',
		'.ytp-ad-overlay-slot .ytp-ad-overlay-close-button',
		'.ytp-ad-image-overlay .ytp-ad-overlay-close-button',
		'.ytp-ad-overlay-close'
	];

	/* Markers meaning "an ad is on screen right now". */
	var ADMARK = [
		'.ytp-ad-skip-button', '.ytp-ad-skip-button-modern',
		'ytp-skip-ad-button-renderer', '.ytp-ad-player-overlay',
		'.ytp-ad-duration-remaining', '#movie_player.ad-interrupting',
		'.ad-interrupting', 'video#ad_movie_player',
		/* An overlay ad is an ad even with no video of its own. */
		'.ytp-ad-overlay-slot', '.ytp-ad-image-overlay',
		'.ytp-ad-text-overlay'
	];

	function shown(el) {
		if (!el)
			return false;
		var r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	}

	function anysel(list) {
		for (var i = 0; i < list.length; i++)
			if (document.querySelector(list[i]))
				return list[i];
		return null;
	}

	/* The skip button exists in the DOM, hidden, before any ad does, so an ad
	 * is only "showing" when one of its markers is actually on screen. */
	function anyshown(list) {
		for (var i = 0; i < list.length; i++) {
			var els = document.querySelectorAll(list[i]);
			for (var j = 0; j < els.length; j++)
				if (shown(els[j]))
					return list[i];
		}
		return null;
	}

	var lastpress = 0;

	function presskip() {
		/* The loop runs every frame; one press per 150ms is plenty. */
		var now = Date.now();
		if (now - lastpress < 150)
			return false;
		lastpress = now;

		for (var i = 0; i < SKIPSEL.length; i++) {
			var els = document.querySelectorAll(SKIPSEL[i]);
			for (var j = 0; j < els.length; j++) {
				var el = els[j];
				if (!shown(el))
					continue;
				var r = el.getBoundingClientRect();
				var o = {
					bubbles: true, cancelable: true, view: window,
					clientX: r.left + r.width / 2,
					clientY: r.top + r.height / 2
				};
				try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
				try { el.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e) {}
				try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
				try { el.dispatchEvent(new MouseEvent('mouseup', o)); } catch (e) {}
				try { el.dispatchEvent(new MouseEvent('click', o)); } catch (e) {}
				try { el.click(); } catch (e) {}
				stats.play++;
				report('play', 'skip:' + SKIPSEL[i]);
				return true;
			}
		}
		if (location.href.indexOf('ytadtest=1') !== -1 && !window.__ytadskipdiag) {
			window.__ytadskipdiag = 1;
			var d = [];
			for (var k = 0; k < SKIPSEL.length; k++) {
				var e2 = document.querySelectorAll(SKIPSEL[k]);
				if (e2.length) {
					var r2 = e2[0].getBoundingClientRect();
					d.push(SKIPSEL[k] + ' n=' + e2.length + ' ' +
					       Math.round(r2.width) + 'x' + Math.round(r2.height));
				}
			}
			report('skipdiag', d.join(' | ') || 'no candidates at all');
		}
		return false;
	}

	/* Overlay ads have no skip button of their own, just a close control in
	 * the corner; press it as well as the instream skip. That control is a
	 * custom element on the real player, so fire a whole pointer/mouse run
	 * plus a native click, and never press the same node twice. */
	function pressel(el, label, force) {
		if (el.__ytadpressed || (!force && !shown(el)))
			return false;
		el.__ytadpressed = 1;
		var r = el.getBoundingClientRect();
		var o = {
			bubbles: true, cancelable: true, view: window,
			clientX: r.left + r.width / 2,
			clientY: r.top + r.height / 2
		};
		try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e) {}
		try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('mouseup', o)); } catch (e) {}
		try { el.dispatchEvent(new MouseEvent('click', o)); } catch (e) {}
		stats.play++;
		report('play', label);
		return true;
	}

	var lastclose = 0;

	function pressclose() {
		/* Same budget as the skip press: the loop runs every frame. */
		var now = Date.now();
		if (now - lastclose < 150)
			return false;
		lastclose = now;
		for (var i = 0; i < OVERCLOSE.length; i++) {
			var els = document.querySelectorAll(OVERCLOSE[i]);
			for (var j = 0; j < els.length; j++)
				if (pressel(els[j], 'overlay-close:' + OVERCLOSE[i]))
					return true;
		}
		return false;
	}

	/* The dom layer removes the overlay panel outright; give its close
	 * control one press first so the page's own dismissal handler runs. */
	function pressclosein(root) {
		var hit = false;
		for (var i = 0; i < OVERCLOSE.length && !hit; i++) {
			var els = root.querySelectorAll(OVERCLOSE[i]);
			for (var j = 0; j < els.length && !hit; j++)
				hit = pressel(els[j], 'overlay-close-dom:' + OVERCLOSE[i], 1);
			if (!hit && root.matches(OVERCLOSE[i]))
				hit = pressel(root, 'overlay-close-dom:' + OVERCLOSE[i], 1);
		}
		return hit;
	}

	function playvideo() {
		return document.querySelector('video.html5-main-video') ||
		       document.querySelector('video');
	}

	var wasad = false;

	/* Was the main video playing when the ad came in? YouTube may pause it
	 * a few frames before any ad marker shows, so remember when it was last
	 * seen playing rather than only its state at the instant the ad starts. */
	var lastplaying = 0;
	var wasplaying = false;
	/* After an ad that interrupted playback, keep nudging the main video
	 * back into play until this deadline; YouTube sometimes hands it back
	 * paused, which used to need a manual space press. */
	var resumeuntil = 0;
	var lastresume = 0;

	/* A real user pausing (or doing anything) during the resume window wins:
	 * never fight a deliberate pause. */
	function userinput(e) {
		if (e.isTrusted)
			resumeuntil = 0;
	}
	window.addEventListener('keydown', userinput, true);
	window.addEventListener('pointerdown', userinput, true);

	function resumemain(v) {
		var now = Date.now();
		if (!resumeuntil)
			return;
		if (now > resumeuntil) {
			resumeuntil = 0;
			report('play', 'resume-timeout');
			return;
		}
		if (!v || v.ended)
			return;
		if (!v.paused) {
			/* Playing on its own again; done. */
			resumeuntil = 0;
			return;
		}
		if (now - lastresume < 250)
			return;
		lastresume = now;
		/* The player API keeps YouTube's UI state in sync; the raw play()
		 * is the fallback when the API is not exposed. */
		var mp = document.getElementById('movie_player');
		try { if (mp && typeof mp.playVideo === 'function') mp.playVideo(); } catch (e) {}
		try {
			var p = v.play();
			if (p && p.catch)
				p.catch(function () {});
		} catch (e) {}
		stats.play++;
		report('play', 'resume-main');
	}

	function playskip() {
		var v = playvideo();
		var mark = anyshown(ADMARK);

		/* A non-video overlay is a still panel with a link and a close
		 * button; no video marker ever reveals it, so probe for the close
		 * control on every pass, ad or no ad. */
		try { pressclose(); } catch (e) {}

		if (!mark) {
			if (wasad) {
				wasad = false;
				report('adend', v ? {
					dur: +(v.duration || 0).toFixed(1),
					t: +v.currentTime.toFixed(1),
					resume: wasplaying
				} : null);
				/* The ad cut into playback: make sure the main video picks
				 * back up instead of sitting paused after the ad. */
				if (wasplaying)
					resumeuntil = Date.now() + 5000;
				wasplaying = false;
			}
			/* Ad gone: hand the player back the state we took from it. */
			if (v && v.__ytadrate !== undefined) {
				try { v.playbackRate = v.__ytadrate; } catch (e) {}
				try { v.muted = v.__ytadmuted; } catch (e) {}
				delete v.__ytadrate;
				delete v.__ytadmuted;
			}
			resumemain(v);
			if (v && !v.paused && !v.ended)
				lastplaying = Date.now();
			return;
		}

		if (!wasad) {
			wasad = true;
			/* Playing now, playing a moment ago, or still owed a resume from
			 * a previous ad in the same pod: resume once the ad is over. */
			wasplaying = !!(v && !v.paused && !v.ended) ||
			             Date.now() - lastplaying < 1500 || resumeuntil > 0;
			resumeuntil = 0;
			report('adstart', v ? {
				mark: mark,
				dur: +(v.duration || 0).toFixed(1),
				t: +v.currentTime.toFixed(1),
				playing: wasplaying
			} : { mark: mark });
		}

		if (v) {
			/* Silence first: the first audible frame is what users notice. */
			if (v.__ytadrate === undefined) {
				v.__ytadrate = v.playbackRate;
				v.__ytadmuted = v.muted;
			}
			v.muted = true;

			if (v.duration && isFinite(v.duration)) {
				var end = v.duration - 0.15;
				try {
					var sl = v.seekable.length;
					if (sl && v.seekable.end(sl - 1) < end)
						end = v.seekable.end(sl - 1) - 0.05;
				} catch (e) {}
				/* One jump ends the ad, and it is re-applied every tick because
				 * YouTube keeps dragging the playhead back during a midroll. */
				if (v.currentTime < end - 0.1) {
					try { v.currentTime = end; stats.play++; report('play', 'jump-to-end'); } catch (e) {}
				}
			}
			/* YouTube resets the rate when an ad starts. */
			if (v.playbackRate < 16) {
				try { v.playbackRate = 16; } catch (e) {}
			}
		}

		presskip();
	}

	/* YouTube flags an ad by changing classes, so react to that mutation at
	 * once instead of waiting for the next poll. */
	function watchplay() {
		var pending = false;
		var mo = new MutationObserver(function () {
			if (pending)
				return;
			pending = true;
			requestAnimationFrame(function () {
				pending = false;
				try { playskip(); } catch (e) {}
			});
		});
		mo.observe(document.documentElement, {
			attributes: true, attributeFilter: ['class'],
			subtree: true, childList: true
		});
	}

	var frame = 0;
	function loop() {
		frame++;
		/* Every frame while an ad is up, roughly 4x a second otherwise. */
		if (anyshown(ADMARK) || (frame & 15) === 0)
			try { playskip(); sweepresources(); } catch (e) {}
		requestAnimationFrame(loop);
	}

	if (document.documentElement)
		watchplay();
	else
		document.addEventListener('DOMContentLoaded', watchplay);
	requestAnimationFrame(loop);

	/* ?ytadtest=1 fakes an ad on the real player once it exists, so the seek,
	 * the mute and the skip all run against YouTube's own video element. */
	function adtest() {
		if (location.href.indexOf('ytadtest=1') === -1)
			return;
		setInterval(function () {
			var mp = document.querySelector('#movie_player');
			var v = playvideo();
			if (!mp || !v || !v.duration || anyshown(ADMARK))
				return;
			mp.classList.add('ad-interrupting');
			if (!document.querySelector('.ytp-ad-skip-button')) {
				var b = document.createElement('button');
				b.className = 'ytp-ad-skip-button';
				b.textContent = 'Skip ad';
				b.style.cssText = 'position:absolute;right:16px;bottom:60px;' +
					'z-index:1;background:#222;color:#fff;padding:10px 14px;border:0';
				b.addEventListener('click', function () {
					report('play', 'test-skip-button-clicked');
					mp.classList.remove('ad-interrupting');
					b.remove();
				});
				mp.appendChild(b);
			}
			report('adtest', { dur: +v.duration.toFixed(1), t: +v.currentTime.toFixed(1) });
		}, 700);
	}
	adtest();

	setInterval(function () { killads(document); }, 1000);

	report('ready', { host: HOST, yt: ONYTHOST });
})();
