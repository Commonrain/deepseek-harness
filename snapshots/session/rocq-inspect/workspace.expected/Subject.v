Lemma identity : forall P : Prop, P -> P.
Proof.
  intros P HP. assumption.
Qed.

Lemma split_example (P Q : Prop) : P /\ Q -> Q /\ P.
Proof.
  intros [HP HQ].
  split.
  - exact HQ.
  - exact HP.
Qed.
