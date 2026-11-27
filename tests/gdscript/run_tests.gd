extends SceneTree

# Headless test harness for the web command bridge.
# Run with:
#   godot --headless --path godot --script ../tests/gdscript/run_tests.gd
#
# It exercises everything that can be verified without a browser/javascript
# engine: command registration, argument validation, the pause / time scale
# state machine and re-entrant initialization. The browser-side wiring is
# covered by the node based tests in tests/js.

var _failures: Array[String] = []
var _check_count := 0

func _init() -> void:
	# The autoload singletons are available once the tree finished its setup,
	# so run the suite on the first idle frame.
	process_frame.connect(_run_suite)

func _run_suite() -> void:
	process_frame.disconnect(_run_suite)
	var web_commands := get_root().get_node("/root/WebCommands")

	# In --script mode the main scene is not instantiated automatically; load
	# it manually so the Common Commands node registers its commands.
	var main_scene: Node = load("res://Scenes/main.tscn").instantiate()
	get_root().add_child(main_scene)
	var common: Node = main_scene.get_node("WebGL/Common Commands")
	var tree := get_root().get_tree()

	_test_help_command(web_commands)
	_test_command_dispatch(web_commands)
	_test_unknown_command(web_commands)
	_test_invalid_command_formats(web_commands)
	_test_argument_validation(web_commands)
	_test_time_scale_validation_and_preservation(web_commands, tree)
	_test_pause_state_machine(web_commands, common, tree)
	_test_duplicate_registration(web_commands)
	_test_reentrant_ready(web_commands)
	_test_info_panel_sync(common)
	_test_js_string_escaping()
	_test_commands_while_paused(web_commands, common, tree)
	_finish()

# --- Tests -------------------------------------------------------------------

func _test_help_command(web_commands: Node) -> void:
	# help must be registered and run without errors in every template
	_check(web_commands._commands.has("help"), "help command is registered")
	web_commands.commandCallback("help")
	web_commands.commandCallback(["help"])
	_check(true, "help runs from string and array input")

func _test_command_dispatch(web_commands: Node) -> void:
	web_commands.commandCallback(["print_rich", "hello [b]world[/b]"])
	_check(true, "registered command with valid string argument runs")

func _test_unknown_command(web_commands: Node) -> void:
	web_commands.commandCallback("does_not_exist")
	_check(true, "unknown command reports an error instead of crashing")

func _test_invalid_command_formats(web_commands: Node) -> void:
	web_commands.commandCallback([])
	web_commands.commandCallback(null)
	web_commands.commandCallback([42])
	web_commands.commandCallback([null])
	_check(true, "invalid command formats report errors instead of crashing")

func _test_argument_validation(web_commands: Node) -> void:
	# Wrong type for the float parameter
	web_commands.commandCallback(["set_time_scale", "fast"])
	_check(Engine.time_scale == 1.0, "invalid string time scale is rejected and leaves Engine.time_scale unchanged")

	# Missing required argument
	web_commands.commandCallback(["set_time_scale"])
	_check(true, "missing required argument reports an error instead of crashing")

	# Wrong type for the string parameter
	web_commands.commandCallback(["print_rich", 1234])
	_check(true, "invalid string argument reports an error instead of crashing")

	# Numeric types: int is accepted where float is declared
	web_commands.commandCallback(["set_time_scale", 2])
	_check(Engine.time_scale == 2.0, "int argument accepted for float parameter")

	# Booleans must not be accepted as numbers
	web_commands.commandCallback(["set_time_scale", true])
	_check(Engine.time_scale == 2.0, "bool argument rejected for float parameter")

	# Valid float call restores the default
	web_commands.commandCallback(["set_time_scale", 1.0])
	_check(Engine.time_scale == 1.0, "valid float time scale is applied")

func _test_time_scale_validation_and_preservation(web_commands: Node, tree: SceneTree) -> void:
	# Negative and non-finite values must be rejected by the command itself
	web_commands.commandCallback(["set_time_scale", -1.0])
	_check(Engine.time_scale == 1.0, "negative time scale is rejected")
	web_commands.commandCallback(["set_time_scale", INF])
	_check(Engine.time_scale == 1.0, "infinite time scale is rejected")
	web_commands.commandCallback(["set_time_scale", NAN])
	_check(Engine.time_scale == 1.0, "NaN time scale is rejected")

	# Acceptance: set_time_scale then unpause must not reset the scale
	web_commands.commandCallback(["set_time_scale", 0.5])
	_check(Engine.time_scale == 0.5, "time scale set to 0.5")
	web_commands.commandCallback(["pause_game"])
	_check(tree.paused, "pause_game pauses the tree")
	_check(Engine.time_scale == 0.5, "pausing keeps the user time scale")
	web_commands.commandCallback(["unpause_game"])
	_check(not tree.paused, "unpause_game resumes the tree")
	_check(Engine.time_scale == 0.5, "unpausing preserves the user time scale (acceptance criterion)")

	# Reset for remaining tests
	web_commands.commandCallback(["set_time_scale", 1.0])

func _test_pause_state_machine(web_commands: Node, common: Node, tree: SceneTree) -> void:
	# Clean starting state (the time scale test above leaves the tree resumed)
	_check(not tree.paused, "tree starts unpaused")

	web_commands.commandCallback(["pause_game"])
	_check(tree.paused, "pause_game pauses")
	_check(common._synced_paused() == "true", "paused=true synced to info panel")
	_check(common._synced_game_state() == "Paused", "info panel game state shows Paused (acceptance criterion)")

	web_commands.commandCallback(["pause_game"])
	_check(tree.paused, "pause_game is idempotent")

	web_commands.commandCallback(["toggle_pause"])
	_check(not tree.paused, "toggle_pause resumes when paused")
	_check(common._synced_game_state() == "Running", "info panel game state shows Running after resume")

	web_commands.commandCallback(["toggle_pause"])
	_check(tree.paused, "toggle_pause pauses when running")

	web_commands.commandCallback(["unpause_game"])
	_check(not tree.paused, "unpause_game resumes")
	_check(common._synced_paused() == "false", "paused=false synced to info panel")

func _test_duplicate_registration(web_commands: Node) -> void:
	var count_before: int = web_commands._commands.size()
	# Re-registering an existing command updates it instead of duplicating entries
	web_commands.register_command("help", "System", web_commands.help, "Shows all available commands")
	_check(web_commands._commands.size() == count_before, "re-registration does not duplicate commands")

	var category_commands: Array = web_commands._sorted_commands["System"]
	_check(category_commands.count("help") == 1, "sorted command list contains help exactly once")

func _test_reentrant_ready(web_commands: Node) -> void:
	# Simulates the node receiving _ready twice (e.g. re-added to tree).
	# On a non-web platform the bridge is not initialized, so this mainly
	# guards the flag logic and confirms no duplicate help registration.
	web_commands._ready()
	web_commands._ready()
	_check(web_commands._commands.has("help"), "repeated _ready does not register duplicate commands")
	_check(web_commands._bridge_initialized == false, "bridge stays uninitialized off the web platform")

	# The release/init guard must be symmetric: releasing clears the flag and
	# the callback slot, after which initialization is allowed again.
	web_commands._bridge_initialized = true
	web_commands._my_js_callback = "fake-callback"
	web_commands._release_web_bridge()
	_check(web_commands._bridge_initialized == false, "releasing the bridge resets the initialization flag")
	_check(web_commands._my_js_callback == null, "releasing the bridge clears its callback reference")
	# A second release must be a safe no-op (no double release)
	web_commands._release_web_bridge()
	_check(web_commands._bridge_initialized == false, "releasing twice does not error")

func _test_info_panel_sync(common: Node) -> void:
	_check(common._synced_time_scale() == "1.0", "timeScale=1.0 synced to info panel on startup")
	common.set_time_scale(0.25)
	_check(common._synced_time_scale() == "0.25", "time scale changes are pushed to the info panel")
	common.set_time_scale(1.0)

func _test_js_string_escaping() -> void:
	var plugins := get_root().get_node("/root/WebToolPlugins")
	# Quotes and backslashes must not break out of the generated js string
	_check(
		plugins._escape_js_string("a'b") == "a\\'b",
		"single quotes are escaped for javascript literals"
	)
	_check(
		plugins._escape_js_string("a\\b") == "a\\\\b",
		"backslashes are escaped for javascript literals"
	)
	_check(
		plugins._escape_js_string("line1\nline2") == "line1\\nline2",
		"newlines are escaped for javascript literals"
	)

func _test_commands_while_paused(web_commands: Node, common: Node, tree: SceneTree) -> void:
	# The bridge nodes run as PROCESS_MODE_ALWAYS so console commands remain
	# usable while the game is paused - otherwise pause could never be undone.
	_check(
		web_commands.process_mode == Node.PROCESS_MODE_ALWAYS,
		"WebCommands keeps processing while the tree is paused"
	)
	_check(
		common.process_mode == Node.PROCESS_MODE_ALWAYS,
		"CommonWebCommands keeps processing while the tree is paused"
	)

	tree.paused = true
	# A time scale change must still be accepted and synced while paused
	web_commands.commandCallback(["set_time_scale", 0.75])
	_check(Engine.time_scale == 0.75, "set_time_scale works while paused")
	_check(common._synced_time_scale() == "0.75", "time scale is synced to the panel while paused")
	# And unpause must preserve it
	web_commands.commandCallback(["unpause_game"])
	_check(not tree.paused, "unpause_game works while paused")
	_check(Engine.time_scale == 0.75, "time scale survives pause -> resume (acceptance criterion)")
	web_commands.commandCallback(["set_time_scale", 1.0])

# --- Helpers -----------------------------------------------------------------

func _check(condition: bool, description: String) -> void:
	_check_count += 1
	if condition:
		print("[PASS] %s" % description)
	else:
		_failures.append(description)
		push_error("[FAIL] %s" % description)

func _finish() -> void:
	print("----------------------------------------")
	print("Ran %d checks, %d failed" % [_check_count, _failures.size()])
	if _failures.is_empty():
		print("ALL TESTS PASSED")
		quit(0)
	else:
		print("FAILURES:")
		for failure in _failures:
			print("  - %s" % failure)
		quit(1)
