(* Files and search directories that determine an already loaded proof environment. *)
[%%if rocq = "8.18" || rocq = "8.19"]
let library_path name =
  Loadpath.try_locate_absolute_library name
[%%else]
let library_path name =
  match Loadpath.locate_absolute_library name with
  | Ok path -> path
  | Error _ -> raise Not_found
[%%endif]

let stamp path =
  let actual = Unix.realpath path in
  let stat = Unix.stat actual in
  actual, stat.Unix.st_dev, stat.Unix.st_ino, stat.Unix.st_size,
  stat.Unix.st_mtime, stat.Unix.st_ctime

let capture () =
  let libraries = List.map library_path (Library.loaded_libraries ()) in
  let directories = List.map Loadpath.physical (Loadpath.get_load_paths ()) in
  let packages = Findlib.recorded_packages Findlib.Record_load @ Findlib.recorded_packages Findlib.Record_core in
  let package_files name =
    let base = Findlib.package_directory name in
    let predicates = Findlib.recorded_predicates () in
    (* Match Coq's dynamic loader: plugin takes precedence over archive(plugin,...). *)
    let archives = try Findlib.package_property predicates name "plugin" with Not_found ->
      try Findlib.package_property ("plugin" :: predicates) name "archive" with Not_found -> "" in
    let files = archives
      |> String.map (function ' ' | '\t' | '\n' | '\r' | ',' -> ' ' | character -> character)
      |> String.split_on_char ' ' |> List.filter (fun path -> path <> "")
      |> List.map (Findlib.resolve_path ~base) in
    base :: Findlib.package_meta_file name :: files in
  let packages = List.concat_map package_files packages in
  let paths = List.sort_uniq String.compare (libraries @ directories @ packages) in
  let stamps = List.map (fun path -> path, stamp path) paths in
  fun () -> List.for_all (fun (path, before) -> try stamp path = before with
    | Unix.Unix_error _ | Sys_error _ -> false) stamps
