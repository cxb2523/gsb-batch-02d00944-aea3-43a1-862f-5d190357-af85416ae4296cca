extends Node

# Dictionary to store all registered commands
# Format: { "command_name": { "method": method_ref, "category": str, "description": str, "params": [] } }
var _commands = {}
# Sorted structure for categories and commands
# Format: { category: [sorted_command_names] }
var _sorted_commands = {}

var _my_js_callback
var externalator
# Guards against registering the same javascript callback more than once
# (e.g. when _ready runs again after the node is re-added to the tree).
var _bridge_initialized := false

func _ready():
	# The command bridge must keep accepting browser console commands while
	# the game is paused, otherwise pause_game could never be undone from
	# the console.
	process_mode = Node.PROCESS_MODE_ALWAYS

	if OS.has_feature("web"):
		_initialize_web_bridge()

	# Register built-in commands
	register_command("help", "System", help, "Shows all available commands")
	# Add more built-in commands here

	if OS.has_feature("web"):
		print("Godot WebCommands ready -> Run 'godotFunctions.runCommand(\"help\")' in the browser console to see usage")

# Registers the runCommand entry point with the surrounding browser page.
# Works with both the Develop template (which provides the externalator
# interface) and the Release template (which only provides godotFunctions).
func _initialize_web_bridge() -> void:
	if _bridge_initialized:
		# Re-entrant _ready must not create or register another callback.
		return
	_bridge_initialized = true

	_my_js_callback = JavaScriptBridge.create_callback(commandCallback)

	if JavaScriptBridge.eval("typeof externalator !== 'undefined'", true):
		# Develop template: use the externalator interface
		externalator = JavaScriptBridge.get_interface("externalator")
		externalator.addGodotFunction('runCommand', _my_js_callback)
	else:
		# Release template (or any custom shell without externalator):
		# expose the callback on window.godotFunctions ourselves instead
		# of silently failing.
		var window_js = JavaScriptBridge.get_interface("window")
		var godot_functions = window_js.godotFunctions
		if godot_functions == null:
			godot_functions = JavaScriptBridge.create_object("Object")
			window_js.godotFunctions = godot_functions
		godot_functions.runCommand = _my_js_callback

func _exit_tree() -> void:
	_release_web_bridge()

# Releases the javascript callback reference. Godot 4 has no explicit
# delete_callback API: dropping the reference on the javascript side lets the
# callback be garbage collected, and a re-initialized node registers a fresh one.
func _release_web_bridge() -> void:
	if not _bridge_initialized:
		return
	_bridge_initialized = false
	if OS.has_feature("web") and _my_js_callback != null:
		# Drop the reference on the javascript side so the callback can be
		# garbage collected and a re-initialized node registers a fresh one.
		JavaScriptBridge.eval(
			"if (window.godotFunctions) { delete window.godotFunctions.runCommand; }",
			false
		)
	_my_js_callback = null

func register_command(commandName: String, category: String, method: Callable, description: String, params: Array = []):
	commandName = commandName.to_lower()

	# If the command was registered before, drop its old sorted entry first so
	# re-registration (also under a different category) cannot leave duplicates.
	if _commands.has(commandName):
		var previous_category: String = _commands[commandName]["category"]
		if _sorted_commands.has(previous_category):
			_sorted_commands[previous_category].erase(commandName)

	# Store command in main dictionary
	_commands[commandName] = {
		"method": method,
		"category": category,
		"description": description,
		"params": params
	}

	# Update sorted structure
	if not _sorted_commands.has(category):
		_sorted_commands[category] = []

	# Insert command name in sorted position, removing any previous entry first
	# so re-registering a command does not duplicate it in the sorted list
	var commands = _sorted_commands[category]
	commands.erase(commandName)
	var insert_pos = 0
	for existing_command in commands:
		if commandName < existing_command:
			break
		insert_pos += 1
	commands.insert(insert_pos, commandName)

func commandCallback(args):
	# Handle both string and array inputs
	var command_name = null
	var command_args = []

	if args is String:
		command_name = args
	elif args is Array and args.size() > 0:
		command_name = args[0]
		command_args = args.slice(1)
	else:
		_report_error("Invalid command format: expected a command name string or a non-empty array")
		return

	if not (command_name is String):
		_report_error("Invalid command name: expected a string but got %s" % _type_name(command_name))
		return

	# change command name to be always lower case
	command_name = command_name.to_lower()

	if not _commands.has(command_name):
		_report_error("Command not found: " + command_name)
		return

	var command = _commands[command_name]

	# Basic parameter validation: reject bad input with an error instead of
	# letting the engine crash inside the invoked method.
	var validation_error := _validate_arguments(command_name, command.params, command_args)
	if validation_error != "":
		_report_error(validation_error)
		return

	command.method.callv(command_args)

# Validates the arguments of a command against the parameter declarations
# stored at registration time (e.g. ["scale: float", "message: String"]).
# Returns an empty string when the call is valid, otherwise an error message.
func _validate_arguments(command_name: String, param_specs: Array, command_args: Array) -> String:
	var required_count := param_specs.size()
	if command_args.size() < required_count:
		return "Command '%s' expects %d argument(s) but got %d" % [
			command_name,
			required_count,
			command_args.size()
		]

	for index in required_count:
		var spec := str(param_specs[index])
		var colon_index := spec.find(":")
		var param_name := spec
		var type_name := ""
		if colon_index >= 0:
			param_name = spec.substr(0, colon_index).strip_edges()
			type_name = spec.substr(colon_index + 1).strip_edges().to_lower()

		var value = command_args[index]
		if not _value_matches_type(value, type_name):
			return "Invalid argument for parameter '%s' of command '%s': expected %s but got %s (%s)" % [
				param_name,
				command_name,
				type_name if type_name != "" else "any",
				str(value),
				_type_name(value)
			]

	return ""

func _value_matches_type(value, type_name: String) -> bool:
	match type_name:
		"":
			# No type declared, anything is accepted
			return true
		"string":
			return value is String
		"int", "integer":
			return value is int and not value is bool
		"float", "number":
			# Godot numeric conversion: an int is a valid float argument
			return (value is float or value is int) and not value is bool
		"bool", "boolean":
			return value is bool
		_:
			# Unknown type declarations are not enforced to avoid breaking commands
			push_warning("Unknown parameter type '%s' - skipping validation" % type_name)
			return true

func _type_name(value) -> String:
	match typeof(value):
		TYPE_NIL:
			return "null"
		TYPE_BOOL:
			return "bool"
		TYPE_INT:
			return "int"
		TYPE_FLOAT:
			return "float"
		TYPE_STRING:
			return "String"
		TYPE_ARRAY:
			return "Array"
		TYPE_DICTIONARY:
			return "Dictionary"
		_:
			return "type %d" % typeof(value)

func _report_error(message: String) -> void:
	push_error("WebCommands: " + message)

func help():
	var help_text = ""

	# Display commands using pre-sorted structure
	for category in _sorted_commands:
		help_text += "[b]%s[/b]\n" % category

		for command_name in _sorted_commands[category]:
			var command = _commands[command_name]
			var params_str = ""
			for param in command.params:
				params_str += ", " + str(param)

			help_text += "  runCommand(\"%s\"%s) -> %s\n" % [
				command_name,
				params_str,
				command.description
			]

	# Strip all newlines and spaces before and after the text
	help_text = help_text.strip_edges()

	print(help_text)
