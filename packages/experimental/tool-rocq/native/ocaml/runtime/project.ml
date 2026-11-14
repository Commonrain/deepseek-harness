(** Project-file discovery and Coq/Rocq initialization in the active switch. *)

type t = { root : string; file : string option; arguments : string list }

let rec discover directory =
  match List.find_opt Sys.file_exists
      [Filename.concat directory "_RocqProject"; Filename.concat directory "_CoqProject"] with
  | Some file -> Some file
  | None -> let parent = Filename.dirname directory in
      if parent = directory then None else discover parent

let resolve ~source ~root ~project_file ~no_project ~arguments =
  let file = if no_project then None else match project_file with
    | Some path -> Some (Unix.realpath path)
    | None -> discover (Filename.dirname source.Source.path) in
  let root = match root, file with
    | Some path, _ -> Unix.realpath path
    | None, Some path -> Filename.dirname path
    | None, None -> Filename.dirname source.Source.path in
  if not (Sys.is_directory root) then
    Errors.raise_error "INVALID_PROJECT" ("Project root is not a directory: " ^ root);
  let project_args = match file with
    | None -> []
    | Some file ->
        let project = CoqProject_file.read_project_file
            ~warning_fn:(fun warning -> Printf.eprintf "Project warning: %s\n%!" warning) file in
        CoqProject_file.coqtop_args_from_project project in
  { root; file; arguments = project_args @ arguments }

let usage = Boot.Usage.{ executable_name = "proof_state_diff"; extra_args = ""; extra_options = "" }

[%%if rocq = "8.18" || rocq = "8.19" || rocq = "8.20"]
let parse_args arguments = Coqargs.parse_args ~usage ~init:Coqargs.default arguments
let init_runtime opts = Coqinit.init_runtime opts
[%%else]
let parse_args arguments = Coqargs.parse_args ~init:Coqargs.default arguments
let init_runtime opts =
  Coqinit.init_runtime ~usage opts;
  Coqinit.init_document opts;
  Coqargs.injection_commands opts
[%%endif]

let initialize project =
  (match Build_info.opam_switch_prefix, Sys.getenv_opt "OPAM_SWITCH_PREFIX" with
   | Some compiled, Some selected when Unix.realpath compiled <> Unix.realpath selected ->
       Errors.raise_error "ENVIRONMENT_MISMATCH"
         ("This executable was built in " ^ compiled ^ "; run it in that switch or rebuild it in " ^ selected ^ ".")
   | _ -> ());
  Unix.chdir project.root;
  Coqinit.init_ocaml ();
  let opts, remaining = parse_args project.arguments in
  if remaining <> [] then
    Errors.raise_error "INVALID_COQ_ARGUMENTS"
      ("Unrecognized Coq/Rocq arguments: " ^ String.concat " " remaining);
  let injections = init_runtime opts in
  Safe_typing.allow_delayed_constants := true;
  injections

let to_json project =
  `Assoc ["root", `String project.root;
          "projectFile", (match project.file with None -> `Null | Some s -> `String s);
          "opamSwitchPrefix", (match Build_info.opam_switch_prefix with None -> `Null | Some s -> `String s);
          "arguments", `List (List.map (fun s -> `String s) project.arguments)]
