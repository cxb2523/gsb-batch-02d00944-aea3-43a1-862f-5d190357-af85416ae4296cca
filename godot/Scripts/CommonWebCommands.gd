extends Node

# Last values pushed to the info panel. Kept in GDScript so the synchronized
# state can be verified in tests and stays consistent if pushed again.
var _synced_variables := {}

func _ready():
	# Commands must stay invokable while the game is paused (e.g. unpause_game)
	process_mode = Node.PROCESS_MODE_ALWAYS

	var web_commands = get_node("/root/WebCommands")
	var category = "CommonWebCommands"

	# Register commands to be usable from the console
	web_commands.register_command(
		"set_time_scale",
		category,
		set_time_scale,
		"Sets the game time scale",
		["scale: float"]
	)

	web_commands.register_command(
		"log_memory",
		category,
		log_memory,
		"Logs current memory usage"
	)

	web_commands.register_command(
		"print_example",
		category,
		log_example_message,
		"Logs an example rich text message to the console (BBCode)"
	)

	web_commands.register_command(
		"print_rich",
		category,
		log_rich_message,
		"Logs a rich text message to the console (BBCode)",
		["message: String"]
	)

	web_commands.register_command(
		"toggle_pause",
		category,
		toggle_pause,
		"Toggles the game pause state"
	)

	web_commands.register_command(
		"pause_game",
		category,
		pause_game,
		"Pauses the game"
	)

	web_commands.register_command(
		"unpause_game",
		category,
		unpause_game,
		"Unpauses the game"
	)

	web_commands.register_command(
		"quit",
		category,
		quit_game,
		"Quits the application"
	)

	# Show the current engine state in the info panel on startup
	_sync_state_to_info_panel()

# Pushes the pause and time scale state to the browser info panel through
# WebToolPlugins. Called after every command that changes either value so
# that the panel always reflects the actual engine state.
func _sync_state_to_info_panel() -> void:
	var paused := get_tree().paused
	_set_synced_variable("paused", "true" if paused else "false")
	_set_synced_variable("timeScale", _format_time_scale(Engine.time_scale))
	_set_synced_variable("gameState", "Paused" if paused else "Running")

func _set_synced_variable(variable_name: String, variable_value: String) -> void:
	_synced_variables[variable_name] = variable_value
	WebToolPlugins.set_variable(variable_name, variable_value)

# Test helpers for observing the state that was pushed to the info panel
func _synced_paused() -> String:
	return _synced_variables.get("paused", "")

func _synced_time_scale() -> String:
	return _synced_variables.get("timeScale", "")

func _synced_game_state() -> String:
	return _synced_variables.get("gameState", "")

func _format_time_scale(scale: float) -> String:
	# Avoid locale dependent decimal separators and trim trailing noise
	return str(snapped(scale, 0.0001))

func set_time_scale(scale: float):
	if not is_finite(scale) or scale < 0.0:
		push_error("WebCommands: time scale must be a finite, non-negative number, got %s" % str(scale))
		return
	Engine.time_scale = scale
	print("Time scale set to: ", scale)
	_sync_state_to_info_panel()

func log_memory():
	var stats = Performance.get_monitor(Performance.MEMORY_STATIC)
	print("Static Memory: %d MB" % (stats / (1024 * 1024)))

func log_rich_message(message: String):
	print_rich(message)

func log_example_message():
	print("This is an [b]example of a [i]rich text[/i] message [bgcolor=black][color=white](print())[/color][/bgcolor][/b]. [color=red]It supports[/color] [b]BBCode[/b] [url=https://docs.godotengine.org/en/stable/classes/class_%40globalscope.html#class-globalscope-method-print-rich]like this[/url].")
	print_rich("This is an [b]example of a [i]rich text[/i] message (print_rich())[/b]. [color=red]It supports[/color] [b]BBCode[/b] [url=https://docs.godotengine.org/en/stable/classes/class_%40globalscope.html#class-globalscope-method-print-rich]like this[/url].")
	push_warning("This is a warning message (push_warning())")
	push_error("This is an error message (push_error())")

func toggle_pause():
	get_tree().paused = !get_tree().paused
	# Only the pause flag changes; the user's time scale is intentionally left untouched
	print("Game pause state: ", "Paused" if get_tree().paused else "Unpaused")
	_sync_state_to_info_panel()

func pause_game():
	get_tree().paused = true
	print("Game paused")
	_sync_state_to_info_panel()

func unpause_game():
	get_tree().paused = false
	# Do NOT reset Engine.time_scale here: resuming must preserve the
	# time scale the user configured before pausing.
	print("Game unpaused")
	_sync_state_to_info_panel()

func quit_game():
	print("Quitting application...")
	get_tree().quit()
