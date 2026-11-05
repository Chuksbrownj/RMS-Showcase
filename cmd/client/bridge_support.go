package main

// supportBridgeScript is injected immediately after the main smart-client
// bridge. It reports offline-queue depth for support bundles and adds a
// one-click support action to the connection modal. The download endpoint is
// still protected by the per-launch loopback token.
const supportBridgeScript = `<script>
(function() {
	var supportButtonId = 'rms-smart-support';

	function countOfflineQueue() {
		return new Promise(function(resolve) {
			var settled = false;
			var timer = setTimeout(function() {
				if (!settled) {
					settled = true;
					resolve(0);
				}
			}, 1500);
			function finish(n) {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(n || 0);
			}
			try {
				if (typeof indexedDB === 'undefined') {
					finish(0);
					return;
				}
				var req = indexedDB.open('rms_offline', 2);
				req.onupgradeneeded = function(e) {
					var db = e.target.result;
					if (!db.objectStoreNames.contains('pendingOrders')) {
						db.createObjectStore('pendingOrders', { keyPath: 'id', autoIncrement: true });
					}
				};
				req.onsuccess = function(e) {
					var db = e.target.result;
					try {
						var tx = db.transaction('pendingOrders', 'readonly');
						var countReq = tx.objectStore('pendingOrders').count();
						countReq.onsuccess = function() {
							var n = countReq.result || 0;
							db.close();
							finish(n);
						};
						countReq.onerror = function() {
							db.close();
							finish(0);
						};
					} catch (_) {
						try { db.close(); } catch (__) {}
						finish(0);
					}
				};
				req.onerror = function() { finish(0); };
				req.onblocked = function() { finish(0); };
			} catch (_) {
				finish(0);
			}
		});
	}

	function countTransactionQueue() {
		try {
			var raw = localStorage.getItem('rms_transactions_queue');
			if (!raw) return 0;
			var parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.length : 0;
		} catch (_) {
			return 0;
		}
	}

	function postTelemetry() {
		return Promise.all([countOfflineQueue(), Promise.resolve(countTransactionQueue())])
			.then(function(values) {
				var payload = {
					queue_depth: values[0] || 0,
					transaction_queue_depth: values[1] || 0,
					online: !!navigator.onLine,
					visibility: document.visibilityState || '',
					page: window.location.pathname || ''
				};
				return fetch('/client-api/telemetry', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload),
					cache: 'no-store',
					credentials: 'same-origin'
				});
			})
			.catch(function() {});
	}

	function triggerSupportBundle() {
		var btn = document.getElementById(supportButtonId);
		var original = btn ? btn.innerHTML : '';
		if (btn) {
			btn.disabled = true;
			btn.innerHTML = 'Preparing...';
		}

		postTelemetry().finally(function() {
			fetch('/client-api/support-bundle', {
				cache: 'no-store',
				credentials: 'same-origin'
			})
				.then(function(res) {
					if (!res.ok) throw new Error('HTTP ' + res.status);
					return res.blob();
				})
				.then(function(blob) {
					var url = URL.createObjectURL(blob);
					var a = document.createElement('a');
					a.href = url;
					a.download = 'rms-client-support.zip';
					document.body.appendChild(a);
					a.click();
					setTimeout(function() {
						URL.revokeObjectURL(url);
						a.remove();
					}, 1500);
				})
				.catch(function(err) {
					alert('Support bundle failed: ' + (err && err.message ? err.message : 'unknown error'));
				})
				.finally(function() {
					if (btn) {
						btn.disabled = false;
						btn.innerHTML = original || 'Support';
					}
				});
		});
	}

	function bindSupportButton() {
		var btn = document.getElementById(supportButtonId);
		if (btn && !btn.__rmsSupportBound) {
			btn.__rmsSupportBound = true;
			btn.addEventListener('click', triggerSupportBundle);
		}
	}

	window.__RMS_CLIENT_REPORT_TELEMETRY__ = postTelemetry;
	window.downloadRMSSupportBundle = triggerSupportBundle;

	setTimeout(postTelemetry, 1200);
	setInterval(postTelemetry, 30000);
	window.addEventListener('online', postTelemetry);
	window.addEventListener('offline', postTelemetry);
	window.addEventListener('keydown', function(e) {
		if (e.ctrlKey && e.altKey && (e.key === 's' || e.key === 'S')) {
			e.preventDefault();
			triggerSupportBundle();
		}
	});

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', bindSupportButton);
	} else {
		bindSupportButton();
	}
})();
</script>`
