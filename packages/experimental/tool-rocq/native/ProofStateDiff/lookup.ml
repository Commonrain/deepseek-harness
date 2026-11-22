(** Merge declarations visible to Rocq with bounded source matches. *)

open Proof_runtime
module Option = Stdlib.Option

type scope = Environment | Project
type view = Statement | Proof | Definition
type query = Names of string list | Search of string option * string list * bool
type request = { query : query; within : string option; scope : scope; view : view; limit : int }
type limits = { files : int; file_bytes : int; results : int }

let invalid message = Errors.raise_error "INVALID_LOOKUP" message

let parse limits text =
  let open Yojson.Safe.Util in
  try
    let value = Yojson.Safe.from_string text in
    let get key parse = member key value |> to_option parse in
    let strings key = get key (fun value -> to_list value |> List.map to_string) |> Option.value ~default:[] in
    let names = strings "names" and symbols = strings "symbols" and pattern = get "pattern" to_string in
    let goal = Option.value ~default:false (get "goal" to_bool) in
    let within = get "module" to_string in
    let scope = match get "scope" to_string with None | Some "environment" -> Environment
      | Some "project" -> Project | _ -> invalid "Use environment or project for scope." in
    let view = match get "view" to_string with None | Some "statement" -> Statement
      | Some "proof" -> Proof | Some "definition" -> Definition | _ -> invalid "Use statement, proof or definition for view." in
    let limit = Option.value ~default:limits.results (get "limit" to_int) in
    if limit < 1 || limit > limits.results || List.length names > limits.results || List.length symbols > limits.results then
      invalid "The query exceeds the configured result limit.";
    List.iter (fun name -> ignore (Lookup_env.qualid name)) (names @ symbols @ Option.to_list within);
    let query = match names, pattern, symbols, goal, within with
      | [], None, [], false, None -> invalid "Supply names, a pattern, symbols, a module or the current goal."
      | [], _, _, _, _ -> Search (pattern, symbols, goal)
      | names, None, [], false, _ -> Names names
      | _ -> invalid "Use names for exact lookup or search fields for discovery." in
    (match view, query with
     | Statement, _ -> ()
      | _, Names [name] when String.contains name '.' -> ()
     | _ -> invalid "Expand a single declaration by its fully qualified name.");
    {query; within; scope; view; limit}
  with Yojson.Json_error _ | Type_error _ -> invalid "Expected a JSON lookup request."

let take limit values =
  let rec collect limit acc = function
    | [] -> List.rev acc, false
    | _ when limit = 0 -> List.rev acc, true
    | value :: rest -> collect (limit - 1) (value :: acc) rest in
  collect limit [] values

let string s = `String s
let optional render = function None -> `Null | Some value -> render value

let trimmed_range (source : Source.t) first last =
  let space = function ' ' | '\t' | '\r' | '\n' -> true | _ -> false in
  let rec start byte = if byte < last && space source.text.[byte] then start (byte + 1) else byte in
  let first = start first in
  let rec stop byte = if byte > first && space source.text.[byte - 1] then stop (byte - 1) else byte in
  first, stop last

let source_json request (entry : Lookup_source.entry) current =
  let {Lookup_source.file; declaration; matched_artifact} = entry in
  let source = file.source in
  let start, stop = declaration.statement in
  let body = match request.view, declaration.body_kind with
    | Proof, Some "proof" | Definition, Some "definition" -> declaration.body
    | _ -> None in
  `Assoc ["file", string source.path; "version", string (Source.version source);
    "matchesArtifact", `Bool matched_artifact; "currentSource", `Bool current;
    "kind", string declaration.kind; "range", Source.range source start stop;
    "statement", string (String.trim (Source.slice source start stop));
    "body", optional (fun (first, last) ->
      let first, last = trimmed_range source first last in
      `Assoc ["range", Source.range source first last; "text", string (Source.slice source first last)]) body]

let matches_name requested name =
  name = requested || String.ends_with ~suffix:("." ^ requested) name

let statement_symbols statement =
  let open Names in
  let lexer = CLexer.Lexer.tok_func (Gramlib.Stream.of_string statement) in
  let keywords = Lookup_source.lexer () in
  let rec scan acc =
    match Gramlib.LStream.next keywords lexer with
    | Tok.IDENT name | Tok.FIELD name -> scan (Id.Set.add (Id.of_string name) acc)
    | Tok.EOI -> acc
    | _ -> scan acc
    | exception (CLexer.Error.E _ | Gramlib.Stream.Failure) -> acc in
  scan Id.Set.empty

let query_matches source (declaration : Lookup_source.declaration) = function
  | Names names -> List.exists (fun name -> matches_name name declaration.name) names
  | Search (_, symbols, _) ->
      let start, stop = declaration.statement in
      let terms = lazy (statement_symbols (Source.slice source start stop)) in
      List.for_all (fun symbol ->
        let basename = List.hd (List.rev (String.split_on_char '.' symbol)) in
        Names.Id.Set.mem (Names.Id.of_string basename) (Lazy.force terms)) symbols

let goal state =
  match state.Vernacstate.interp.lemmas with
  | None -> None
  | Some lemmas ->
      Vernacstate.LemmaStack.with_top lemmas ~f:(fun proof ->
        match (Proof.data (Declare.Proof.get proof)).goals with [] -> None | first :: _ -> Some first)

let at_position options limits request state =
  let source = options.Inspect.source in
  let check_cancelled = options.check_cancelled in
  Vernacstate.unfreeze_full_state state;
  let sigma, env = Dm.Utilities.context_of_vernac_state state in
  let loaded = List.map Names.DirPath.to_string (Library.loaded_libraries ()) |> CString.Set.of_list in
  let current = Lib.library_dp () in
  let current_name = Names.DirPath.to_string current in
  let roots = Lookup_source.mapped_roots options.project in
  let within name =
    (match request.within with None -> true | Some prefix -> Lookup_env.has_module name prefix)
    && (match request.view, request.query with Statement, _ -> true | _, Names [exact] -> exact = name | _ -> false) in
  let environment_error = ref None in
  let environment, environment_limited = match request.query with
    | Names names ->
        let seen = Hashtbl.create request.limit in
        let groups = List.map (Lookup_env.exact env sigma ~within) names in
        let primary, alternatives = List.fold_right (fun group (firsts, rest) ->
          match group with [] -> firsts, rest | first :: more -> first :: firsts, more @ rest) groups ([], []) in
        let entries = primary @ alternatives in
        let entries = List.filter (fun (row : Lookup_env.declaration) ->
          if Hashtbl.mem seen row.name then false else (Hashtbl.add seen row.name (); true)) entries in
        take request.limit entries
    | Search (pattern, symbols, use_goal) ->
        let active_goal = if not use_goal then None else match goal state with
          | Some goal -> Some goal
          | None -> Errors.raise_error "NO_GOAL" "There is no focused proof goal at this position." in
        let patterns = Option.to_list pattern @ symbols in
        (try Lookup_env.search state env sigma ~within ~patterns ~goal:active_goal ~limit:request.limit
         with error when CErrors.noncritical error ->
           let message = Pp.string_of_ppcmds (CErrors.iprint_no_report (Exninfo.capture error)) in
           if request.scope = Project && pattern = None && not use_goal then
             (environment_error := Some message; [], false)
           else Errors.raise_error "LOOKUP_PATTERN" message) in
  let indexes = Hashtbl.create 16 in
  let incomplete = ref false in
  let index_file (file : Lookup_source.file) =
    let names = lazy (Lookup_source.glob_names ~roots ~max_bytes:limits.file_bytes file |> CString.Set.of_list) in
    let entries, complete = Lookup_source.declarations ~check_cancelled file in
    if not complete then incomplete := true;
    entries
    |> List.map (fun (declaration : Lookup_source.declaration) ->
      declaration, fun () -> Lookup_source.{file; declaration; matched_artifact = CString.Set.mem declaration.name (Lazy.force names)}) in
  let get_index (file : Lookup_source.file) =
    let key = file.source.path, file.library in
    match Hashtbl.find_opt indexes key with
    | Some entries -> entries
    | None ->
        let index = index_file file in
        Hashtbl.add indexes key index;
        index in
  let current_file = Lookup_source.{source; library = Some current_name; compiled = None} in
  let locate (row : Lookup_env.declaration) =
    match row.library with
    | None -> None
    | Some library ->
        let is_current = Names.DirPath.equal library current in
        let file = if is_current then Some current_file
          else Lookup_source.loaded_file ~roots ~max_bytes:limits.file_bytes library in
        Option.bind file (fun file ->
          get_index file |> List.find_map (fun ((declaration : Lookup_source.declaration), entry) ->
            if declaration.name = row.name then Some (source_json request (entry ()) is_current) else None)) in
  let visible = Hashtbl.create request.limit in
  let rows = List.map (fun (row : Lookup_env.declaration) ->
    Hashtbl.add visible row.name ();
    `Assoc ["name", string row.name; "reference", string row.reference; "availability", string "available";
      "signature", string row.signature; "arguments", string row.arguments;
      "module", optional (fun library -> string (Names.DirPath.to_string library)) row.library;
      "source", Option.value ~default:`Null (locate row)]) environment in
  let remaining = request.limit - List.length environment in
  let can_search_source = match request.query with
    | Names _ | Search (None, _, false) | Search (_, _ :: _, _) -> true
    | Search _ -> false in
  let source_rows, source_limited, file_limited =
    if request.scope = Environment || remaining = 0 || not can_search_source
       || request.view <> Statement && rows <> [] then [], false, false else
    let mapped, file_limited = Lookup_source.mapped_files ~roots ~max_files:limits.files ~module_:request.within in
    let files = (source.path, current_name, None) :: mapped in
    let rec collect acc remaining more = function
      | [] -> List.rev acc, more
      | _ when remaining = 0 -> List.rev acc, true
      | (path, module_name, compiled) :: rest ->
          check_cancelled ();
          let file = if path = source.path then Some current_file
            else Lookup_source.entry_file ~roots ~max_bytes:limits.file_bytes ~library:(Some module_name) ?compiled path in
          (match file with
           | None -> incomplete := true; collect acc remaining more rest
           | Some file ->
               let matched = index_file file |> List.filter (fun ((declaration : Lookup_source.declaration), _) ->
                 not (Hashtbl.mem visible declaration.name) && within declaration.name
                 && query_matches file.source declaration request.query) in
               let matched, extra = take remaining matched in
               let acc = List.fold_left (fun acc (_, make_entry) ->
                 let (entry : Lookup_source.entry) = make_entry () in
                 Hashtbl.replace visible entry.declaration.name ();
                 let library_loaded = CString.Set.mem module_name loaded in
                 let availability = if entry.matched_artifact && not library_loaded then "requires-import" else "source-only" in
                 `Assoc ["name", string entry.declaration.name; "reference", `Null;
                   "availability", string availability; "signature", `Null; "arguments", `Null;
                   "module", string module_name; "source", source_json request entry (path = source.path)] :: acc) acc matched in
               collect acc (remaining - List.length matched) (more || extra) rest) in
    let rows, limited = collect [] remaining false files in
    rows, limited, file_limited in
  let matches = rows @ source_rows in
  let unmatched = match request.query with
    | Search _ -> []
    | Names names ->
        let returned = Hashtbl.fold (fun name () acc -> name :: acc) visible [] in
        List.filter (fun name -> not (List.exists (matches_name name) returned)) names in
  Source.require_version (Source.read source.path) (Some (Source.version source));
  `Assoc ["schemaVersion", `Int 1; "operation", string "lookup"; "status", string "ok";
    "sourceVersion", string (Source.version source); "matches", `List matches;
    "unmatched", `List (List.map string unmatched);
    "limited", `Bool (environment_limited || source_limited || file_limited || !incomplete);
    "environmentError", optional string !environment_error;
    "sourceSearch", string (match request.scope, can_search_source with
      | Environment, _ -> "disabled" | Project, true -> "declarations" | Project, false -> "requires-symbols")], 0

let run options limits request =
  let request = parse limits request in
  Trial.run ~at_prefix:(at_position options limits request) options ""
