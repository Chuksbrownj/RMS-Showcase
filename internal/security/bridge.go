package security

type Bridge interface {
	ValidateJWT(token string) (role string, valid bool, err error)
	SanitizeInput(input string) (sanitized string, err error)
	SignTransaction(payload []byte) (signature string, err error)
}
