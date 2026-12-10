package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"golang.org/x/crypto/bcrypt"
	"phyless/backend/internal/auth"
	"phyless/backend/internal/models"
	"phyless/backend/internal/store"
)

var errInitialSetupComplete = ErrInitialSetupComplete.New(nil)

func (s *Server) handleSetupStatus(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.Read()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, ErrStore.New(nil))
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"configured": len(cfg.Users) > 0})
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	if body.Password == "" {
		writeErr(w, http.StatusBadRequest, ErrPasswordRequired.New(nil))
		return
	}
	hash, err := passwordHash(body.Password)
	if err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidPassword.New(nil))
		return
	}
	var user models.User
	err = s.store.Update(func(cfg *store.Config) error {
		if len(cfg.Users) != 0 {
			return errInitialSetupComplete
		}
		id, err := store.NewID("u")
		if err != nil {
			return err
		}
		user = models.User{ID: id, Username: "admin", PasswordHash: hash, Role: models.RoleAdmin}
		cfg.Users = append(cfg.Users, user)
		return nil
	})
	if err != nil {
		if errors.Is(err, errInitialSetupComplete) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, ErrStore.New(nil))
		return
	}
	s.issueToken(w, user, false)
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Remember bool   `json:"remember"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	cfg, err := s.store.Read()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, ErrStore.New(nil))
		return
	}
	for _, u := range cfg.Users {
		if strings.EqualFold(u.Username, strings.TrimSpace(body.Username)) && u.Role.Valid() {
			if err := bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(body.Password)); err != nil {
				break
			}
			s.issueToken(w, u, body.Remember)
			return
		}
	}
	writeErr(w, http.StatusUnauthorized, ErrInvalidCredentials.New(nil))
}

func (s *Server) issueToken(w http.ResponseWriter, user models.User, remember bool) {
	ttl := auth.TokenTTL
	if remember {
		ttl = auth.RememberTokenTTL
	}
	token, err := auth.GenerateTokenTTL(user.ID, user.Username, user.Role, user.TokenVersion, ttl, s.jwtSecret)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, ErrTokenIssue.New(nil))
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"token": token})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	// ponytail: stateless JWT, logout is client-side token discard
	writeJSON(w, http.StatusOK, map[string]string{"message": "logged out"})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	claims := auth.FromContext(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"id":       claims.UserID,
		"username": claims.Username,
		"role":     claims.Role,
	})
}
