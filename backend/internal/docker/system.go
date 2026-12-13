package docker

import (
	"context"

	"github.com/moby/moby/client"
	"github.com/moby/moby/client/pkg/versions"
	"phyless/backend/internal/apierr"
)

// DiskUsageCategory is one row of `docker system df`, in bytes.
type DiskUsageCategory struct {
	Count       int64 `json:"count"`
	Active      int64 `json:"active"`
	Size        int64 `json:"size"`
	Reclaimable int64 `json:"reclaimable"`
}

type DiskUsage struct {
	Images     DiskUsageCategory  `json:"images"`
	Containers DiskUsageCategory  `json:"containers"`
	Volumes    DiskUsageCategory  `json:"volumes"`
	BuildCache *DiskUsageCategory `json:"build_cache"` // nil when the engine has none (Podman)
	// VolumeSizes is each volume's size by name; -1 when its driver cannot
	// tell (non-local drivers). Volumes the engine sent no usage for are absent.
	VolumeSizes map[string]int64 `json:"-"`
}

// SystemDiskUsage is `docker system df -v`: the SDK computes reclaimable
// sizes the same way the CLI does, for old and new API schemas. Verbose adds
// no daemon walk (it sizes every volume for the totals anyway) but makes API
// ≥1.52 send every image/container/build-cache item too, as the legacy schema
// always did; only the totals and per-volume sizes are kept, the rest is
// dropped once decoded, and the result is cached (see dfCache).
func (c *Client) SystemDiskUsage(ctx context.Context) (DiskUsage, error) {
	res, err := c.DiskUsage(ctx, client.DiskUsageOptions{Containers: true, Images: true, Volumes: true, BuildCache: true, Verbose: true})
	if err != nil {
		return DiskUsage{}, err
	}
	du := DiskUsage{
		Images:      DiskUsageCategory{res.Images.TotalCount, res.Images.ActiveCount, res.Images.TotalSize, res.Images.Reclaimable},
		Containers:  DiskUsageCategory{res.Containers.TotalCount, res.Containers.ActiveCount, res.Containers.TotalSize, res.Containers.Reclaimable},
		Volumes:     DiskUsageCategory{res.Volumes.TotalCount, res.Volumes.ActiveCount, res.Volumes.TotalSize, res.Volumes.Reclaimable},
		VolumeSizes: make(map[string]int64, len(res.Volumes.Items)),
	}
	for _, v := range res.Volumes.Items {
		if v.UsageData != nil {
			du.VolumeSizes[v.Name] = v.UsageData.Size
		}
	}
	// Before API 1.52 the SDK decodes the legacy list schema, where a missing
	// "BuildCache" key (Podman's compat /system/df) leaves Items nil; Docker
	// always sends the list, possibly empty.
	if !versions.LessThan(c.ClientVersion(), "1.52") || res.BuildCache.Items != nil {
		b := res.BuildCache
		du.BuildCache = &DiskUsageCategory{b.TotalCount, b.ActiveCount, b.TotalSize, b.Reclaimable}
	}
	return du, nil
}

// PruneResult is one category of a prune: objects removed and bytes freed.
type PruneResult struct {
	Deleted   int    `json:"deleted"`
	Reclaimed uint64 `json:"reclaimed"`
	Error     string `json:"error,omitempty"`
	// Code/params of Error when phyless authored it (docs/i18n.md).
	ErrorCode   string            `json:"error_code,omitempty"`
	ErrorParams map[string]string `json:"error_params,omitempty"`
}

// notHelper keeps phyless's own helper objects (upgrade-helper result
// container, busybox volume) out of a prune.
func notHelper() client.Filters { return make(client.Filters).Add("label!", RoleLabel) }

// PruneContainers removes stopped containers (running ones, phyless's own
// included, are never pruned by the daemon).
func (c *Client) PruneContainers(ctx context.Context) (PruneResult, error) {
	res, err := c.ContainerPrune(ctx, client.ContainerPruneOptions{Filters: notHelper()})
	return PruneResult{Deleted: len(res.Report.ContainersDeleted), Reclaimed: res.Report.SpaceReclaimed}, err
}

func (c *Client) PruneNetworks(ctx context.Context) (PruneResult, error) {
	res, err := c.NetworkPrune(ctx, client.NetworkPruneOptions{})
	return PruneResult{Deleted: len(res.Report.NetworksDeleted)}, err
}

// ErrAnonymousVolumePrune: the engine's volume prune would also delete named volumes.
var ErrAnonymousVolumePrune = apierr.Def("system.prune_anonymous_volumes_unsupported", "该引擎的卷清理会同时删除未使用的具名卷，不支持仅清理匿名卷").New(nil)

// PruneVolumes removes unused volumes: anonymous only, or named ones too
// when all. Docker prunes only anonymous volumes by default from API 1.42;
// older APIs and Podman prune every unused volume and know no "all" filter,
// so anonymous-only is refused there rather than deleting named volumes.
func (c *Client) PruneVolumes(ctx context.Context, all bool) (PruneResult, error) {
	v, err := c.Version(ctx) // also negotiates, so ClientVersion is the daemon's
	if err != nil {
		return PruneResult{}, err
	}
	modern := !EngineFrom(v, SystemInfo{}).Podman() && !versions.LessThan(c.ClientVersion(), "1.42")
	if !all && !modern {
		return PruneResult{}, ErrAnonymousVolumePrune
	}
	res, err := c.VolumePrune(ctx, client.VolumePruneOptions{All: all && modern, Filters: notHelper()})
	return PruneResult{Deleted: len(res.Report.VolumesDeleted), Reclaimed: res.Report.SpaceReclaimed}, err
}

// PruneImages removes dangling images, or with unused every image no
// container uses (`docker image prune -a`).
func (c *Client) PruneImages(ctx context.Context, unused bool) (PruneResult, error) {
	dangling := "true"
	if unused {
		dangling = "false"
	}
	res, err := c.ImagePrune(ctx, client.ImagePruneOptions{Filters: make(client.Filters).Add("dangling", dangling)})
	// ponytail: counts untag+delete entries like the CLI's list, not distinct images
	return PruneResult{Deleted: len(res.Report.ImagesDeleted), Reclaimed: res.Report.SpaceReclaimed}, err
}

// PruneBuildCache removes dangling build cache, or with all every unused
// record (`docker builder prune -a`).
func (c *Client) PruneBuildCache(ctx context.Context, all bool) (PruneResult, error) {
	res, err := c.BuildCachePrune(ctx, client.BuildCachePruneOptions{All: all})
	return PruneResult{Deleted: len(res.Report.CachesDeleted), Reclaimed: res.Report.SpaceReclaimed}, err
}
