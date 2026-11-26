# .woland/

Ce dossier appartient à WolandIDE. Il contient ce que l'IDE sait de ce projet et qui doit voyager
avec lui : les zones gelées (`zones.json`), le journal du contrat (`contract-log.json`)…

- Il est fait pour être commité avec le code : un collègue (ou toi, sur une autre machine) retrouve
  les mêmes zones et le même historique.
- Il ne contient jamais de secret (ni clé, ni mot de passe, ni valeur de variable d'environnement).
- Tu peux le supprimer sans risque : WolandIDE repartira de zéro pour ce projet.
