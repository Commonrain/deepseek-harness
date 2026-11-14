From Coq Require Import List.
Import ListNotations.
Lemma map_length_local : forall A B (f : A -> B) (xs : list A), length (map f xs) = length xs.
Proof. intros; apply map_length. Qed.
