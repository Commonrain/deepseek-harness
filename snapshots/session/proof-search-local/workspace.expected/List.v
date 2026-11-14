Lemma map_length : forall A B (f : A -> B) xs, length (map f xs) = length xs.
Proof. induction xs; simpl; congruence. Qed.
