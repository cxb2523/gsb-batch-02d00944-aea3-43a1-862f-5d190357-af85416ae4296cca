extends Node

# Make this a singleton by adding it to Project Settings -> Autoload
# with the name "WebToolPlugins", using a class_name does not work for WebGL

# The js counterpart (web-tool-plugins.js) is included in both web templates
var _has_js_plugins := false
# Whether our document keydown interception is currently bound.
# Keeping this state in GDScript makes the binding idempotent and lets us
# release it when the page is hidden or the node leaves the tree.
var _shortcut_listener_bound := false
# Same guard for the visibilitychange listener.
var _visibility_listener_bound := false

func _ready():
	# Keep plugin functionality (info panel updates, ...) available while
	# the game is paused.
	process_mode = Node.PROCESS_MODE_ALWAYS

	# Allow browser shortcuts like F12, Ctrl+R, etc.
	if OS.get_name() == "Web":
		_has_js_plugins = JavaScriptBridge.eval("typeof WebToolPlugins !== 'undefined'", true)
		_bind_shortcut_listener()
		# Release and re-bind when the page visibility changes, so hidden
		# pages never keep duplicate listeners around.
		if not _visibility_listener_bound:
			_visibility_listener_bound = true
			JavaScriptBridge.eval(
				"document.addEventListener('visibilitychange', window.__godotWebToolVisibilityHandler);",
				false
			)

func _exit_tree() -> void:
	if OS.get_name() != "Web":
		return
	_unbind_shortcut_listener()
	if _visibility_listener_bound:
		_visibility_listener_bound = false
		JavaScriptBridge.eval(
			"document.removeEventListener('visibilitychange', window.__godotWebToolVisibilityHandler);"
			+ " delete window.__godotWebToolVisibilityHandler;",
			false
		)

# Installs the shortcut interception exactly once. The handler itself lives in
# javascript (see the evaluated source below) and is stored on the window so
# the same reference can be removed again later.
func _bind_shortcut_listener() -> void:
	if _shortcut_listener_bound:
		return
	_shortcut_listener_bound = true
	JavaScriptBridge.eval("""
		window.__godotWebToolShortcutHandler = function(e) {
			function isBrowserShortcut(event) {
				return (
					event.key === 'F12' || // Open DevTools
					(event.ctrlKey && event.shiftKey && event.key === 'I') ||  // Open DevTools
					(event.metaKey && event.shiftKey && event.key === 'I') ||  // Open DevTools (macOS)
					event.key === 'F5' ||  // Refresh
					(event.ctrlKey && event.key === 'r') ||  // Refresh
					(event.metaKey && event.key === 'r') ||  // Refresh (macOS)
					(event.ctrlKey && event.key === 'w') ||  // Close tab
					(event.metaKey && event.key === 'w') ||  // Close tab (macOS)
					(event.ctrlKey && event.key === 't') ||  // New tab
					(event.metaKey && event.key === 't') ||  // New tab (macOS)
					(event.ctrlKey && event.key === 'Tab') ||  // Switch tabs
					(event.metaKey && event.key === 'Tab') ||  // Switch tabs (macOS)
					(event.ctrlKey && event.shiftKey && event.key === 'Tab') ||  // Switch tabs (reverse)
					(event.metaKey && event.shiftKey && event.key === 'Tab') ||  // Switch tabs (reverse, macOS)
					(event.altKey && event.key === 'Home') ||  // Home page
					(event.ctrlKey && event.key === 'l') ||  // Focus address bar
					(event.metaKey && event.key === 'l') ||  // Focus address bar (macOS)
					(event.altKey && event.key === 'Left') ||  // Back
					(event.metaKey && event.key === '[') ||  // Back (macOS)
					(event.altKey && event.key === 'Right') ||  // Forward
					(event.metaKey && event.key === ']')    // Forward (macOS)
				);
			}

			if (isBrowserShortcut(e)) {
				e.stopPropagation();
				return true;  // Allow the default browser behavior
			}
		};

		window.__godotWebToolVisibilityHandler = function() {
			if (document.hidden) {
				document.removeEventListener('keydown', window.__godotWebToolShortcutHandler, true);
			} else {
				document.addEventListener('keydown', window.__godotWebToolShortcutHandler, true);
			}
		};

		// Remove any previous binding first so repeated initialization
		// (e.g. a second _ready) can never accumulate listeners.
		if (window.__godotWebToolPreviousShortcutHandler) {
			document.removeEventListener('keydown', window.__godotWebToolPreviousShortcutHandler, true);
		}
		window.__godotWebToolPreviousShortcutHandler = window.__godotWebToolShortcutHandler;
		document.addEventListener('keydown', window.__godotWebToolShortcutHandler, true);
	""", false)

func _unbind_shortcut_listener() -> void:
	if not _shortcut_listener_bound:
		return
	_shortcut_listener_bound = false
	JavaScriptBridge.eval("""
		if (window.__godotWebToolShortcutHandler) {
			document.removeEventListener('keydown', window.__godotWebToolShortcutHandler, true);
			delete window.__godotWebToolShortcutHandler;
		}
		delete window.__godotWebToolPreviousShortcutHandler;
	""", false)

func show_info_panel() -> void:
	if OS.get_name() != "Web":
		print("WebToolPlugins.show_info_panel() called")
		return
	if not _has_js_plugins:
		return
	JavaScriptBridge.eval("WebToolPlugins._SetInfoPanelVisible(true);")

func hide_info_panel() -> void:
	if OS.get_name() != "Web":
		print("WebToolPlugins.hide_info_panel() called")
		return
	if not _has_js_plugins:
		return
	JavaScriptBridge.eval("WebToolPlugins._SetInfoPanelVisible(false);")

# Escapes a GDScript string so it can be embedded safely inside a single
# quoted javascript string literal.
func _escape_js_string(value: String) -> String:
	return value.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r")

func set_variable(variable_name: String, variable_value: String) -> void:
	if OS.get_name() != "Web":
		print("WebToolPlugins.set_variable() called - name: '%s', value: '%s'" % [variable_name, variable_value])
		return
	if not _has_js_plugins:
		return
	JavaScriptBridge.eval(
		"WebToolPlugins._SetStringVariable('%s', '%s');" % [
			_escape_js_string(variable_name),
			_escape_js_string(variable_value)
		]
	)

func add_time_tracking_event(event_name: String) -> void:
	if OS.get_name() != "Web":
		print("WebToolPlugins.add_time_tracking_event() called - event: '%s'" % event_name)
		return
	if not _has_js_plugins:
		return
	JavaScriptBridge.eval("WebToolPlugins._AddTimeTrackingEvent('%s');" % _escape_js_string(event_name))

func add_fps_tracking_event(fps: float) -> void:
	if OS.get_name() != "Web":
		# Don't log anything here, since it would spam the console
		return
	if not _has_js_plugins:
		return
	JavaScriptBridge.eval("WebToolPlugins._AddFpsTrackingEvent(%f);" % fps)
